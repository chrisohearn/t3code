import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  FORK_MIGRATIONS_TABLE,
  forkHistoryProblems,
  forkMigrationManifest,
} from "../persistence/ForkMigrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const MIGRATION = "ScheduledTaskStartupVerification";
const taskId = ScheduledTaskId.make("task:verified-startup");
const input: ScheduledTaskUpsertInput = {
  id: taskId,
  title: "Nightly",
  prompt: "Check progress",
  enabled: true,
  verifyStartup: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: ProjectId.make("project:test"),
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
};

const serviceLayer = ScheduledTaskService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ManagedPolicy.layerTest(),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      NodeCrypto.layer,
      Scheduler.layer,
    ),
  ),
);

/** One server process: its own database connection and scheduler on a shared file. */
const asServer = <A, E>(
  dbPath: string,
  body: Effect.Effect<A, E, ScheduledTaskService.ScheduledTaskService | SqlClient.SqlClient>,
) =>
  body.pipe(
    Effect.provide(
      serviceLayer.pipe(
        Layer.provideMerge(
          SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
    Effect.scoped,
  );

const verifyStartupColumn = (sql: SqlClient.SqlClient) =>
  sql<{ verify_startup: number | null }>`
    SELECT verify_startup FROM scheduled_tasks WHERE task_id = ${taskId}
  `.pipe(Effect.map(([row]) => row?.verify_startup));

it.effect("the opt-in survives a restart and an edit that leaves it out", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dbPath = path.join(yield* fs.makeTempDirectoryScoped(), "state.sqlite");
    yield* asServer(
      dbPath,
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        assert.equal((yield* service.upsert(input)).task.verifyStartup, true);
      }),
    );
    yield* asServer(
      dbPath,
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const listed = (yield* service.list()).tasks.find((task) => task.id === taskId);
        assert.equal(listed?.verifyStartup, true);
        // Clients that predate the setting omit it; their edits keep it.
        const { verifyStartup: _omitted, ...withoutSetting } = input;
        const edited = yield* service.upsert({ ...withoutSetting, prompt: "Check progress again" });
        assert.equal(edited.task.verifyStartup, true);
        const off = yield* service.upsert({ ...input, verifyStartup: false });
        assert.isUndefined(off.task.verifyStartup);
        assert.isNull(yield* verifyStartupColumn(yield* SqlClient.SqlClient));
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("an older build keeps working on a database that has the new column and id", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const recorded = yield* sql<{ migration_id: number; name: string }>`
      SELECT migration_id, name FROM ${sql(FORK_MIGRATIONS_TABLE)} ORDER BY migration_id
    `;
    const history = recorded.map((row) => ({ id: row.migration_id, name: row.name }));
    const id = forkMigrationManifest.find(([, name]) => name === MIGRATION)![0];
    assert.deepInclude(history, { id, name: MIGRATION });
    assert.deepStrictEqual(forkHistoryProblems(history), []);

    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(input);
    }).pipe(Effect.provide(serviceLayer));

    // The older build's migrator knows only the ids below this one: it runs nothing and passes.
    const older = forkMigrationManifest.filter(([olderId]) => olderId < id);
    const ran = yield* Migrator.make({})({
      table: FORK_MIGRATIONS_TABLE,
      loader: Migrator.fromRecord(
        Object.fromEntries(
          older.map(([olderId, name]) => [
            `${olderId}_${name}`,
            Effect.die(`an older build must not rerun ${name}`),
          ]),
        ),
      ),
    });
    assert.deepStrictEqual(ran, []);

    // The older build lists columns by name, so it reads past the new one and its upsert leaves it.
    const [row] = yield* sql<{ task_id: string; prompt: string; enabled: number }>`
      SELECT task_id, prompt, enabled FROM scheduled_tasks WHERE task_id = ${taskId}
    `;
    assert.equal(row?.prompt, "Check progress");
    yield* sql`
      INSERT INTO scheduled_tasks (
        task_id, title, prompt, required_output_schema_json, enabled, schedule_json, project_id,
        thread_id, workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
        created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
        last_run_status, last_run_error, run_count
      )
      SELECT task_id, title, 'Edited by an older build', required_output_schema_json, 0,
        schedule_json, project_id, thread_id, workspace_strategy_json, model_selection_json,
        runtime_mode, interaction_mode, created_by, creation_source, created_at, updated_at,
        next_run_at, last_run_at, last_run_status, last_run_error, run_count
      FROM scheduled_tasks WHERE task_id = ${taskId}
      ON CONFLICT (task_id) DO UPDATE SET
        prompt = excluded.prompt,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `;
    assert.equal(yield* verifyStartupColumn(sql), 1);

    // Back on this build, the task is still opted in, and paused as the older build left it.
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const listed = (yield* service.list()).tasks.find((task) => task.id === taskId);
      assert.equal(listed?.verifyStartup, true);
      assert.equal(listed?.enabled, false);
      assert.equal(listed?.prompt, "Edited by an older build");
    }).pipe(Effect.provide(serviceLayer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
