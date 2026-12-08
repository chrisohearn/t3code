import * as Scheduler from "../scheduling/Scheduler.ts";
import * as NodeUtil from "node:util";
import * as NodeOS from "node:os";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it, vi } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  type ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  SecretRef,
  ThreadId,
  CommandId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import { findGitEntry } from "../mcp/gitEntryProbe.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const isScheduledTaskError = Schema.is(ScheduledTaskError);

const threadShell = (
  projectId: ProjectId,
  state: { archivedAt?: string | null; deletedAt?: string | null } = {},
) => ({ projectId, archivedAt: null, deletedAt: null, ...state }) as never;

const insertRow = (
  sql: SqlClient.SqlClient,
  row: {
    id: string | null;
    next: string | null;
    enabled: number;
    status: string;
    scheduleJson?: string;
    prompt?: string;
  },
  now: string,
) =>
  sql`INSERT INTO scheduled_tasks ${sql.insert({
    task_id: row.id,
    title: "task",
    prompt: row.prompt ?? "Run task",
    enabled: row.enabled,
    schedule_json: row.scheduleJson ?? '{"type":"interval","everyMs":60000}',
    project_id: "project:test",
    thread_id: null,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "user",
    creation_source: "web",
    created_at: now,
    updated_at: now,
    next_run_at: row.next,
    last_run_at: null,
    last_run_status: row.status,
    last_run_error: null,
    run_count: 0,
  })}`;

it.effect("loads only due tasks and skips corrupt due rows without decoding settled tasks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-09-09T12:00:00.000Z";
    const secret = "PROMPT-SECRET-DO-NOT-LOG";
    const credential = "CREDENTIAL-SECRET-DO-NOT-LOG";
    for (const row of [
      { id: "due-now", next: now, enabled: 1, status: "never" },
      { id: "", next: now, enabled: 1, status: "never" },
      { id: "   ", next: now, enabled: 1, status: "never" },
      { id: null, next: now, enabled: 1, status: "never" },
      {
        id: "due-earlier",
        next: "2026-09-09T11:00:00.000Z",
        enabled: 1,
        status: "failed",
      },
      { id: "due-bad-date", next: "", enabled: 1, status: "never" },
      {
        id: "due-corrupt",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "due-cred",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: `{"type":"interval","everyMs":"${credential}"}`,
      },
      { id: "disabled", next: now, enabled: 0, status: "never", scheduleJson: "broken" },
      {
        id: "future",
        next: "2026-09-09T12:00:00.001Z",
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "unscheduled",
        next: null,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      { id: "running", next: now, enabled: 1, status: "running", scheduleJson: "broken" },
    ]) {
      yield* insertRow(sql, { ...row, prompt: secret }, now);
    }
    const warnings: unknown[] = [];
    const tasks = yield* ScheduledTaskService.listDueTasks(DateTime.makeUnsafe(now)).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            warnings.push(message);
          }),
        ]),
      ),
    );
    assert.deepEqual(
      tasks.map((task) => task.id),
      ["due-earlier", "due-now"],
    );
    assert.equal(warnings.length, 6);
    const annotations = warnings.map(
      (warning) => (warning as ReadonlyArray<unknown>)[1] as Record<string, unknown>,
    );
    assert.deepEqual(
      annotations.map((annotation) => annotation.taskId),
      ["due-bad-date", null, "", "   ", "due-corrupt", "due-cred"],
    );
    const causes = annotations.map((annotation) => annotation.cause);
    assert.deepEqual(
      causes.map((cause) => (isScheduledTaskError(cause) ? cause.taskId : undefined)),
      [undefined, undefined, undefined, undefined, "due-corrupt", "due-cred"],
    );
    for (const cause of causes) {
      if (cause !== undefined) assert.isTrue(isScheduledTaskError(cause));
    }
    const rendered = NodeUtil.inspect(annotations, { depth: null });
    assert.isFalse(rendered.includes(secret));
    assert.isFalse(rendered.includes(credential));
    const running = yield* sql<{
      last_run_status: string;
    }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'running'`;
    assert.equal(running[0]?.last_run_status, "running");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "releases interrupted runs on startup and still executes due tasks, skipping corrupt rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      const hugeInterval = '{"type":"interval","everyMs":9000000000000000}';
      for (const row of [
        { id: "stuck-valid", next: now, status: "running" },
        { id: "stuck-corrupt", next: now, status: "running", scheduleJson: "broken" },
        { id: "stuck-huge", next: now, status: "running", scheduleJson: hugeInterval },
        { id: null, next: now, status: "running" },
        { id: "due-bad-date", next: "", status: "never" },
        { id: "due-healthy", next: now, status: "never" },
        { id: "due-huge", next: now, status: "never", scheduleJson: hugeInterval },
        { id: "due-second", next: now, status: "never" },
        { id: "due-third", next: now, status: "never" },
      ]) {
        yield* insertRow(sql, { ...row, enabled: 1 }, now);
      }

      yield* TestClock.setTime(Date.parse(now) + 1_000);
      const dispatched = yield* Ref.make(0);
      const lastDispatched = yield* Deferred.make<void>();
      const releaseLast = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            Layer.provideMerge(
              ScheduledTaskService.layer,
              Layer.mergeAll(
                ManagedPolicy.layerTest(),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: () =>
                    Ref.updateAndGet(dispatched, (n) => n + 1).pipe(
                      Effect.andThen((n) =>
                        n === 4
                          ? Deferred.succeed(lastDispatched, undefined).pipe(
                              Effect.andThen(Deferred.await(releaseLast)),
                            )
                          : Effect.void,
                      ),
                      Effect.andThen(Effect.die(new Error("test launch failure"))),
                    ),
                }),
                Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                  namedProjectsRoot: "/projects",
                  isScratchProject: () => Effect.succeed(false),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({}),
                Layer.mock(SecretRequests.SecretRequests)({}),
                NodeCrypto.layer,
                Scheduler.layer,
              ),
            ),
          );
          // The poll delays before its first pass; advance the frozen clock once.
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(lastDispatched);
          const inflight = yield* sql<{
            last_run_status: string;
          }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'due-third'`;
          assert.equal(inflight[0]?.last_run_status, "running");
          yield* Deferred.succeed(releaseLast, undefined);
        }),
      );

      const rows = yield* sql<{
        task_id: string | null;
        last_run_status: string;
        last_run_error: string | null;
        next_run_at: string | null;
        run_count: number;
      }>`SELECT task_id, last_run_status, last_run_error, next_run_at, run_count
       FROM scheduled_tasks ORDER BY task_id`;
      const byId = new Map(rows.map((row) => [row.task_id, row]));
      assert.equal(rows.length, 9);
      assert.equal(byId.get("stuck-valid")?.last_run_status, "failed");
      assert.isNotNull(byId.get("stuck-valid")?.next_run_at);
      assert.equal(byId.get("stuck-corrupt")?.last_run_status, "failed");
      assert.equal(byId.get(null)?.last_run_status, "failed");
      const stuckHuge = byId.get("stuck-huge");
      assert.equal(stuckHuge?.last_run_status, "failed");
      assert.isNull(stuckHuge?.next_run_at);
      for (const id of ["stuck-valid", "stuck-corrupt", "stuck-huge", null]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_error, "Run was interrupted by a server restart.");
        assert.equal(row?.run_count, 1);
      }
      for (const id of ["due-healthy", "due-huge", "due-second"]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_status, "failed");
        assert.isTrue(row?.last_run_error?.includes("test launch failure") === true);
        assert.equal(row?.run_count, 1);
      }
      assert.isNull(byId.get("due-huge")?.next_run_at);
      assert.equal(byId.get("due-bad-date")?.last_run_status, "never");
      assert.equal(byId.get("due-bad-date")?.run_count, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const restartAfterInterruptedFixedTimeRun = (options: {
  readonly accepted: boolean;
  readonly slotAlreadyCompleted?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = (hour: number, minute: number, day: number, second = 0) =>
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 9, day, hour, minute, second, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
    const slot = at(9, 0, 9);
    const nextSlot = at(9, 0, 10);
    const startedAt = options.slotAlreadyCompleted ? at(9, 2, 9) : at(9, 0, 9, 1);
    const slotIso = DateTime.formatIso(DateTime.toUtc(slot));
    const nextSlotIso = DateTime.formatIso(DateTime.toUtc(nextSlot));
    const startedAtIso = DateTime.formatIso(DateTime.toUtc(startedAt));
    const initialRunCount = options.slotAlreadyCompleted ? 1 : 0;
    yield* insertRow(
      sql,
      {
        id: "fixed-interrupted",
        next: options.slotAlreadyCompleted ? nextSlotIso : slotIso,
        enabled: 1,
        status: "running",
        scheduleJson: '{"type":"fixed_time","timeOfDay":"09:00"}',
      },
      slotIso,
    );
    yield* sql`
      UPDATE scheduled_tasks
      SET last_run_at = ${startedAtIso}, run_count = ${initialRunCount}
      WHERE task_id = 'fixed-interrupted'
    `;
    if (options.accepted) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:fixed-interrupted:${DateTime.toEpochMillis(startedAt)}:scheduled`}, 'thread',
          'thread:fixed', 'thread.launch', ${startedAtIso}, 1, 'accepted', NULL)
      `;
    }

    yield* TestClock.setTime(DateTime.toEpochMillis(startedAt) + 60_000);
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          Layer.provideMerge(
            ScheduledTaskService.layer,
            Layer.mergeAll(
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (input) =>
                  Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                    Effect.as({
                      threadId: ThreadId.make("thread:fixed"),
                      resumed: false,
                    } as never),
                  ),
              }),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );

    const [row] = yield* sql<{
      last_run_status: string;
      next_run_at: string | null;
      run_count: number;
    }>`SELECT last_run_status, next_run_at, run_count FROM scheduled_tasks WHERE task_id = 'fixed-interrupted'`;
    return { launches: yield* Ref.get(launches), row, nextSlotIso };
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

const restartAfterInterruptedOnceRun = (accepted: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runAt = "2026-09-09T12:00:00.000Z";
    const startedAt = "2026-09-09T12:00:01.000Z";
    yield* insertRow(
      sql,
      {
        id: "once-interrupted",
        next: runAt,
        enabled: 1,
        status: "running",
        scheduleJson: `{"type":"once","runAt":"${runAt}"}`,
      },
      runAt,
    );
    yield* sql`UPDATE scheduled_tasks SET last_run_at = ${startedAt} WHERE task_id = 'once-interrupted'`;
    if (accepted) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:once-interrupted:${Date.parse(startedAt)}:scheduled`}, 'thread',
          'thread:once', 'thread.launch', ${startedAt}, 1, 'accepted', NULL)
      `;
    }

    yield* TestClock.setTime(Date.parse(startedAt) + 60_000);
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          Layer.provideMerge(
            ScheduledTaskService.layer,
            Layer.mergeAll(
              ManagedPolicy.layerTest(),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (input) =>
                  Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                    Effect.as({
                      threadId: ThreadId.make("thread:once"),
                      resumed: false,
                    } as never),
                  ),
              }),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              NodeCrypto.layer,
              Scheduler.layer,
            ),
          ),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );

    const [row] = yield* sql<{
      last_run_status: string;
      next_run_at: string | null;
    }>`SELECT last_run_status, next_run_at FROM scheduled_tasks WHERE task_id = 'once-interrupted'`;
    return { launches: yield* Ref.get(launches), row };
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect("a one-time run a restart interrupted before dispatch still sends its prompt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedOnceRun(false);
    assert.deepEqual(launches, ["Run task"]);
    assert.notEqual(row?.last_run_status, "failed");
  }),
);

it.effect("a one-time run a restart interrupted after dispatch is not sent again", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedOnceRun(true);
    assert.deepEqual(launches, []);
    assert.equal(row?.next_run_at, null);
  }),
);

it.effect("thread cleanup notifies subscribers and a finishing run cannot recreate the task", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const subscribed = yield* Deferred.make<void>();
    const running = yield* Deferred.make<void>();
    const removed = yield* Deferred.make<void>();
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.die("test dispatch failure")),
              ),
            getThreadShell: () => Effect.succeed(threadShell(ProjectId.make("project:test"))),
          }),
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
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const threadId = ThreadId.make("thread:deleted-during-run");
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:deleted-during-run"),
        title: "Check orchestration",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.subscribeList().pipe(
        Stream.runForEach(({ tasks }) => {
          const current = tasks.find((candidate) => candidate.id === task.id);
          if (current === undefined) return Deferred.succeed(removed, undefined);
          return current.lastRunStatus === "running"
            ? Deferred.succeed(running, undefined)
            : Deferred.succeed(subscribed, undefined);
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      const run = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Deferred.await(running);
      const refused = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      assert.equal(refused.message, "Schedule task is already running.");
      yield* service.deleteForThread(threadId);
      yield* Deferred.await(removed);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(run);
      assert.lengthOf((yield* service.list()).tasks, 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const PREPARATION_FAILURE =
  "Workspace preparation failed during provision worktree: Git command failed in GitWorkflowService.resolveWorktreeBaseRemote (/home/user/app): Failed to resolve the VCS driver for this Git command.";
const THREAD_DELETED = "The run's thread was deleted before the run finished.";

const followerLayer = (
  threadManagement: Layer.Layer<ThreadManagementService.ThreadManagementService>,
  threadLaunch: Layer.Layer<ThreadLaunchService.ThreadLaunchService> = Layer.mock(
    ThreadLaunchService.ThreadLaunchService,
  )({}),
) =>
  ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ManagedPolicy.layerTest(),
        threadLaunch,
        threadManagement,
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

it.effect.each([
  {
    name: "ends failed",
    run: "failed",
    status: "failed",
    error: "Weekly usage limit reached",
    heldWarning: false,
  },
  {
    name: "ends interrupted",
    run: "interrupted",
    status: "failed",
    error: "The run was stopped.",
    heldWarning: false,
  },
  {
    name: "ends cancelled",
    run: "cancelled",
    status: "failed",
    error: "The run was cancelled.",
    heldWarning: false,
  },
  { name: "completes", run: "completed", status: "succeeded", error: null, heldWarning: false },
  {
    name: "completes without the required structured output",
    run: "completed",
    status: "failed",
    error: "The run ended without its required output.",
    needsOutput: true,
    heldWarning: false,
  },
  {
    name: "completes with the required structured output",
    run: "completed",
    status: "succeeded",
    error: null,
    needsOutput: true,
    submitsOutput: true,
    heldWarning: false,
  },
  {
    name: "completes the same occurrence on its bounded continuation",
    run: "completed",
    status: "succeeded",
    error: null,
    needsOutput: true,
    continuationSubmits: true,
    heldWarning: false,
  },
  {
    name: "reports an incomplete checkpoint",
    run: "completed",
    status: "failed",
    error: "The run submitted an incomplete checkpoint.",
    needsOutput: true,
    incompleteOutput: true,
    heldWarning: false,
  },
  {
    name: "rejects a complete checkpoint for another occurrence",
    run: "completed",
    status: "failed",
    error: "The checkpoint does not belong to the original scheduled run.",
    needsOutput: true,
    submitsOutput: true,
    crossOccurrence: true,
    heldWarning: false,
  },
  {
    name: "rejects a complete checkpoint naming another thread",
    run: "completed",
    status: "failed",
    error: "The checkpoint does not belong to the original scheduled run.",
    needsOutput: true,
    submitsOutput: true,
    crossThread: true,
    heldWarning: false,
  },
  {
    name: "rejects a bare run after opting in",
    run: "completed",
    status: "failed",
    error: "The scheduled run lost its required output schema.",
    needsOutput: true,
    bareRun: true,
    heldWarning: false,
  },
  {
    name: "continues two progressing checkpoints and then completes",
    run: "completed",
    status: "succeeded",
    error: null,
    needsOutput: true,
    progresses: true,
    heldWarning: false,
  },
  {
    name: "rejects a higher revision that replaces resolved repository identities",
    run: "completed",
    status: "failed",
    error: "The run submitted an incomplete checkpoint.",
    needsOutput: true,
    progresses: true,
    replacesIdentity: true,
    heldWarning: false,
  },
  // The Jarvis inbox heartbeat failed this way on its first launch and still read as succeeded.
  {
    name: "fails workspace preparation on its first launch",
    run: "failed",
    status: "failed",
    error: PREPARATION_FAILURE,
    unbound: true,
    heldWarning: false,
  },
  {
    name: "is steered into the active run, which completes",
    run: "cancelled",
    status: "succeeded",
    error: null,
    joins: true,
    heldWarning: false,
  },
  {
    name: "loses its soft-deleted thread",
    run: "completed",
    status: "failed",
    error: THREAD_DELETED,
    softDeleted: true,
    heldWarning: false,
  },
  {
    name: "loses its thread while it runs",
    run: "completed",
    status: "failed",
    error: THREAD_DELETED,
    waitFails: "thread",
    heldWarning: false,
  },
  {
    name: "is removed while it runs",
    run: "completed",
    status: "failed",
    error: "The run was removed before it finished.",
    waitFails: "run",
    heldWarning: false,
  },
  {
    name: "finishes a held queued occurrence",
    run: "failed",
    status: "failed",
    error: "Weekly usage limit reached",
    heldWarning: true,
  },
  {
    name: "completes a held queued occurrence",
    run: "completed",
    status: "succeeded",
    error: null,
    heldWarning: true,
  },
] as const)("a run that $name after its message was accepted records its outcome", (outcome) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:quota");
    const unbound = "unbound" in outcome;
    const joins = "joins" in outcome;
    const ended = yield* Deferred.make<void>();
    const sent = yield* Ref.make("");
    const continuations = yield* Ref.make(0);
    const requiredOutputSchema = "needsOutput" in outcome ? { type: "object" } : undefined;
    const run = {
      id: "run:2",
      threadId,
      status: outcome.run,
      ...(requiredOutputSchema === undefined || "bareRun" in outcome
        ? {}
        : { outputSchema: requiredOutputSchema }),
      rootNodeId: "node:root",
      completedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
    };
    const layer = followerLayer(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: (input) =>
          Effect.gen(function* () {
            assert.deepEqual(input.outputSchema, requiredOutputSchema);
            if (input.messageId.startsWith("scheduled-output-continuation:")) {
              const originalMessageId = yield* Ref.get(sent);
              const step = yield* Ref.get(continuations);
              const revision =
                "progresses" in outcome ? step + 1 : "incompleteOutput" in outcome ? 1 : 0;
              assert.equal(
                input.messageId,
                `scheduled-output-continuation:${originalMessageId}:${revision}`,
              );
              assert.isTrue(input.respectSnooze);
              assert.equal(input.scheduledTaskId, "task:quota");
              assert.equal(input.createdBy, "system");
              assert.equal(input.creationSource, "server");
              assert.equal(input.mode, "queue");
              yield* Ref.update(continuations, (count) => count + 1);
              return { run: { id: `run:continuation:${step + 1}` } } as never;
            }
            yield* Ref.set(sent, input.messageId);
            return {} as never;
          }),
        // Deleted once its message was sent, so saving and dispatching still see the thread.
        getThreadShell: () =>
          Effect.map(Ref.get(sent), (messageId) =>
            threadShell(
              projectId,
              "softDeleted" in outcome && messageId !== ""
                ? { deletedAt: "2026-11-12T18:00:00.000Z" }
                : {},
            ),
          ),
        getProjectThreadRecords: () =>
          Effect.map(
            Ref.get(sent),
            (userMessageId) =>
              ({
                runs: [
                  {
                    id: "run:1",
                    status: "completed",
                    userMessageId: "message:earlier",
                    completedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
                  },
                  { ...run, userMessageId },
                ],
                messages: [{ id: userMessageId, runId: joins ? "run:3" : "run:2" }],
                turnItems: [
                  {
                    type: "error",
                    status: "failed",
                    runId: "run:2",
                    nodeId: "node:root",
                    failure: {
                      message: unbound ? PREPARATION_FAILURE : "Weekly usage limit reached",
                    },
                  },
                ],
              }) as never,
          ),
        waitForThread: (input) =>
          Effect.gen(function* () {
            yield* Deferred.await(ended);
            if ("waitFails" in outcome && outcome.waitFails === "run") {
              return yield* new ThreadManagementService.ThreadManagementRunNotFoundError({
                threadId: input.threadId,
                runId: input.runId!,
              });
            }
            if ("waitFails" in outcome) {
              return yield* new ThreadManagementService.ThreadManagementThreadNotFoundError({
                projectId,
                threadId: input.threadId,
              });
            }
            return {
              threadId: input.threadId,
              run: {
                ...run,
                id: input.runId,
                status: joins && input.runId === "run:3" ? "completed" : run.status,
                completedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
                userMessageId: "",
                ...("submitsOutput" in outcome ||
                "incompleteOutput" in outcome ||
                "progresses" in outcome ||
                ("continuationSubmits" in outcome && input.runId === "run:continuation:1")
                  ? {
                      output: {
                        value: {
                          run_id: "crossOccurrence" in outcome ? "run:other" : "run:2",
                          thread_id: "crossThread" in outcome ? "thread:other" : threadId,
                          completion:
                            "incompleteOutput" in outcome ||
                            ("progresses" in outcome && input.runId !== "run:continuation:2")
                              ? "incomplete"
                              : "complete",
                          ...("replacesIdentity" in outcome
                            ? {
                                progress: {
                                  stage: input.runId === "run:continuation:1" ? 2 : 1,
                                  outcome_resolved: true,
                                  resolved_repositories: [
                                    input.runId === "run:continuation:1"
                                      ? "owner/new"
                                      : "owner/old",
                                  ],
                                  resolved_issues: [],
                                },
                              }
                            : {}),
                          checkpoint_revision:
                            input.runId === "run:continuation:1" && "progresses" in outcome ? 2 : 1,
                        },
                        submittedAt: "2026-01-01T00:00:00.000Z",
                      },
                    }
                  : {}),
              },
              timedOut: false,
            } as never;
          }),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          Ref.set(sent, input.initialMessage?.messageId ?? "").pipe(
            Effect.as({ threadId } as never),
          ),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const taskInput = {
        id: ScheduledTaskId.make("task:quota"),
        title: "Quota bookkeeping",
        prompt: "Update the notes",
        ...(requiredOutputSchema === undefined ? {} : { requiredOutputSchema }),
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: unbound ? null : threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      if (requiredOutputSchema !== undefined) {
        const invalid = yield* service
          .upsert({
            ...taskInput,
            requiredOutputSchema: {
              type: "object",
              properties: { completion: { const: "complete" } },
              additionalProperties: false,
            },
          })
          .pipe(Effect.flip);
        assert.include(invalid.message, "must declare completion and run_id");
      }
      const { task } = yield* service.upsert(taskInput);
      const dispatched = yield* service.runNow({ id: task.id });
      if (outcome.heldWarning) {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed',
          last_run_error = 'A previous occurrence is held in the thread queue. Resume or remove it to run this task again.'
          WHERE task_id = ${task.id}`;
      }
      // Pending: the stored status stays the one before this run, a status every client knows.
      assert.equal(
        dispatched.task.lastRunStatus,
        "never",
        dispatched.task.lastRunError ?? undefined,
      );
      assert.equal(dispatched.task.runInProgressSince, dispatched.task.lastRunAt);
      if (requiredOutputSchema !== undefined) {
        const duplicate = yield* Effect.result(service.runNow({ id: task.id }));
        assert.equal(duplicate._tag, "Failure");
      }
      const settled = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter((current) => current?.runInProgressSince === undefined),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Deferred.succeed(ended, undefined);
      const recorded = Option.getOrUndefined(yield* Fiber.join(settled));
      assert.deepEqual(
        { status: recorded?.lastRunStatus, error: recorded?.lastRunError },
        { status: outcome.status, error: outcome.error },
      );
      assert.equal(recorded?.runCount, 1);
      assert.equal(
        yield* Ref.get(continuations),
        "replacesIdentity" in outcome
          ? 1
          : "progresses" in outcome
            ? 2
            : "needsOutput" in outcome && !("submitsOutput" in outcome) && !("bareRun" in outcome)
              ? 1
              : 0,
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a prior run's error remains visible while the next run is pending", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:test");
    const sent = yield* Ref.make<ReadonlyArray<string>>([]);
    const endFirst = yield* Deferred.make<void>();
    const endSecond = yield* Deferred.make<void>();
    const layer = followerLayer(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: (input) =>
          Ref.update(sent, (all) => [...all, input.messageId]).pipe(Effect.as({} as never)),
        getThreadShell: () => Effect.succeed(threadShell(projectId)),
        getProjectThreadRecords: () =>
          Effect.map(
            Ref.get(sent),
            (messages) =>
              ({
                runs: messages.map((userMessageId, index) => ({
                  id: `run:${index}`,
                  status: "running",
                  rootNodeId: "node:root",
                  userMessageId,
                  completedAt: null,
                })),
                messages: messages.map((id, index) => ({ id, runId: `run:${index}` })),
                turnItems: [],
              }) as never,
          ),
        waitForThread: (input) =>
          Deferred.await(input.runId === "run:0" ? endFirst : endSecond).pipe(
            Effect.as({
              threadId: input.threadId,
              run: {
                id: input.runId,
                status: input.runId === "run:0" ? "failed" : "completed",
                rootNodeId: "node:root",
                completedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
              },
              timedOut: false,
            } as never),
          ),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:overlap"),
        title: "Hourly sync",
        prompt: "Sync upstream",
        enabled: true,
        schedule: { type: "interval", everyMs: 60 * 60_000 },
        projectId,
        threadId: ThreadId.make("thread:overlap"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      const firstFailure = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter(
          (current) =>
            current?.lastRunStatus === "failed" && current.runInProgressSince === undefined,
        ),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Deferred.succeed(endFirst, undefined);
      const afterFirst = Option.getOrUndefined(yield* Fiber.join(firstFailure));
      assert.deepEqual(
        { status: afterFirst?.lastRunStatus, error: afterFirst?.lastRunError },
        { status: "failed", error: "The run failed." },
      );
      yield* TestClock.adjust("1 minute");
      const second = yield* service.runNow({ id: task.id });
      assert.deepEqual(
        { status: second.task.lastRunStatus, error: second.task.lastRunError },
        { status: "failed", error: "The run failed." },
      );
      const secondSuccess = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter(
          (current) =>
            current?.lastRunStatus === "succeeded" && current.runInProgressSince === undefined,
        ),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Deferred.succeed(endSecond, undefined);
      const afterSecond = Option.getOrUndefined(yield* Fiber.join(secondSuccess));
      assert.deepEqual(
        {
          status: afterSecond?.lastRunStatus,
          error: afterSecond?.lastRunError,
          since: afterSecond?.runInProgressSince,
        },
        { status: "succeeded", error: null, since: undefined },
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a run still going when the next one starts cannot overwrite the newer run", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:test");
    const sent = yield* Ref.make<ReadonlyArray<string>>([]);
    const endFirst = yield* Deferred.make<void>();
    const endSecond = yield* Deferred.make<void>();
    const layer = followerLayer(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: (input) =>
          Ref.update(sent, (all) => [...all, input.messageId]).pipe(Effect.as({} as never)),
        getThreadShell: () => Effect.succeed(threadShell(projectId)),
        getProjectThreadRecords: () =>
          Effect.map(
            Ref.get(sent),
            (messages) =>
              ({
                runs: messages.map((userMessageId, index) => ({
                  id: `run:${index}`,
                  status: "running",
                  rootNodeId: "node:root",
                  userMessageId,
                  completedAt: null,
                })),
                messages: messages.map((id, index) => ({ id, runId: `run:${index}` })),
                turnItems: [],
              }) as never,
          ),
        waitForThread: (input) =>
          Deferred.await(input.runId === "run:0" ? endFirst : endSecond).pipe(
            Effect.as({
              threadId: input.threadId,
              run: {
                id: input.runId,
                status: input.runId === "run:0" ? "failed" : "completed",
                rootNodeId: "node:root",
                completedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
              },
              timedOut: false,
            } as never),
          ),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:overlap"),
        title: "Hourly sync",
        prompt: "Sync upstream",
        enabled: true,
        schedule: { type: "interval", everyMs: 60 * 60_000 },
        projectId,
        threadId: ThreadId.make("thread:overlap"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      yield* TestClock.adjust("1 minute");
      const second = yield* service.runNow({ id: task.id });
      const states = yield* Queue.unbounded<ScheduledTask | undefined>();
      yield* service.subscribeList().pipe(
        Stream.runForEach(({ tasks }) =>
          Queue.offer(
            states,
            tasks.find((candidate) => candidate.id === task.id),
          ),
        ),
        Effect.forkChild,
      );
      yield* Queue.take(states);
      yield* Deferred.succeed(endFirst, undefined);
      // The first run's follower notifies when it ends; the second run is still the pending one.
      const afterFirst = yield* Queue.take(states);
      assert.deepEqual(
        { status: afterFirst?.lastRunStatus, since: afterFirst?.runInProgressSince },
        { status: "never", since: second.task.lastRunAt },
      );
      yield* Deferred.succeed(endSecond, undefined);
      const afterSecond = yield* Queue.take(states);
      assert.deepEqual(
        {
          status: afterSecond?.lastRunStatus,
          error: afterSecond?.lastRunError,
          since: afterSecond?.runInProgressSince,
        },
        { status: "succeeded", error: null, since: undefined },
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { status: "completed", result: "succeeded", error: null },
  { status: "cancelled", result: "failed", error: "The run was cancelled." },
  { status: "completed", result: "succeeded", error: null, progresses: true },
] as const)("restart follows a $status checkpoint continuation without resending it", (scenario) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = ScheduledTaskId.make("task:required-restart");
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:required-restart");
    const startedAt = "2026-11-12T17:44:47.869Z";
    const schema = { type: "object" };
    const messageId = `scheduled-task-message:${id}:${Date.parse(startedAt)}:scheduled`;
    const progresses = "progresses" in scenario;
    const continuationId = `scheduled-output-continuation:${messageId}:${progresses ? 2 : 0}`;
    const incomplete = (revision: number) => ({
      value: {
        completion: "incomplete",
        run_id: "run:original",
        thread_id: threadId,
        checkpoint_revision: revision,
      },
      submittedAt: startedAt,
    });
    const runs = [
      {
        id: "run:original",
        threadId,
        status: "completed",
        userMessageId: messageId,
        outputSchema: schema,
        ...(progresses ? { output: incomplete(1) } : {}),
      },
      ...(progresses
        ? [
            {
              id: "run:progress",
              threadId,
              status: "completed",
              userMessageId: `scheduled-output-continuation:${messageId}:1`,
              outputSchema: schema,
              output: incomplete(2),
            },
          ]
        : []),
      {
        id: "run:continuation",
        threadId,
        status: scenario.status,
        userMessageId: continuationId,
        outputSchema: schema,
        ...(scenario.status === "completed"
          ? {
              output: {
                value: { completion: "complete", run_id: "run:original", thread_id: threadId },
                submittedAt: startedAt,
              },
            }
          : {}),
      },
    ];
    const ended = yield* Deferred.make<void>();
    const sends = yield* Ref.make(0);
    yield* insertRow(sql, { id, next: null, enabled: 1, status: "succeeded" }, startedAt);
    yield* sql`
      UPDATE scheduled_tasks
      SET last_run_at = ${startedAt}, required_output_schema_json = ${JSON.stringify(schema)}
      WHERE task_id = ${id}
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${messageId}, ${threadId}, 'run:original', 'user', 0, ${startedAt}, ${startedAt}, '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES
        ('run:original', ${threadId}, 1, 'codex', 'completed', ${startedAt}, ${JSON.stringify(runs[0])})
    `;
    const layer = followerLayer(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(threadShell(projectId)),
        getProjectThreadRecords: () =>
          Effect.succeed({
            runs,
            messages: [{ id: messageId, runId: "run:original" }],
            turnItems: [],
          } as never),
        sendToThread: () => Ref.update(sends, (count) => count + 1).pipe(Effect.as({} as never)),
        waitForThread: (input) =>
          Deferred.await(ended).pipe(
            Effect.as({
              threadId,
              run: { ...runs.find((run) => run.id === input.runId), completedAt: null },
              timedOut: false,
            } as never),
          ),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const settled = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((task) => task.id === id)),
        Stream.filter((task) => task !== undefined && task.runInProgressSince === undefined),
        Stream.runHead,
        Effect.forkChild,
      );
      assert.isDefined((yield* service.list()).tasks[0]?.runInProgressSince);
      yield* Deferred.succeed(ended, undefined);
      const recorded = Option.getOrThrow(yield* Fiber.join(settled));
      assert.equal(recorded?.lastRunStatus, scenario.result);
      assert.equal(recorded?.lastRunError, scenario.error);
      assert.equal(yield* Ref.get(sends), 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("reads only the persisted last failed one-shot occurrence without dispatching", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    const dueAt = "2026-11-12T17:00:00.000Z";
    const earlier = "2026-11-12T17:44:47.869Z";
    const startedAt = "2026-11-12T18:00:00.000Z";
    const keys = [
      { taskId: "task:scheduled", trigger: "scheduled", deliveryId: null },
      { taskId: "task:manual", trigger: "manual", deliveryId: null },
      { taskId: "task:webhook", trigger: "webhook", deliveryId: "delivery-1" },
      { taskId: "task:lost", trigger: "scheduled", deliveryId: null },
    ] as const;
    const addRun = (taskId: string, key: string, ordinal: number) =>
      Effect.gen(function* () {
        const messageId = `scheduled-task-message:${taskId}:${key}`;
        const threadId = `thread:${taskId}`;
        const runId = `run:${messageId}`;
        yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${messageId}, ${threadId}, 'run:promoted', 'user', 0, ${startedAt}, ${startedAt},
            ${JSON.stringify({ scheduledTaskId: taskId })})
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${runId}, ${threadId}, ${ordinal}, 'codex', 'cancelled', ${startedAt},
          ${JSON.stringify({ userMessageId: messageId })})
      `;
        return { messageId, threadId, runId };
      });
    const expected = new Map();
    for (const { taskId, trigger, deliveryId } of keys) {
      yield* insertRow(
        sql,
        {
          id: taskId,
          next: null,
          enabled: 1,
          status: "failed",
          scheduleJson: JSON.stringify({ type: "once", runAt: dueAt }),
        },
        earlier,
      );
      yield* sql`
        UPDATE scheduled_tasks SET last_run_at = ${startedAt},
          last_run_webhook_delivery_id = ${deliveryId} WHERE task_id = ${taskId}
      `;
      yield* addRun(taskId, `${Date.parse(earlier)}:scheduled`, 1);
      if (taskId === "task:lost") {
        expected.set(taskId, { status: "unknown", startedAt });
        continue;
      }
      const original = yield* addRun(
        taskId,
        deliveryId === null ? `${Date.parse(startedAt)}:${trigger}` : `webhook:${deliveryId}`,
        2,
      );
      expected.set(taskId, {
        status: "known",
        startedAt,
        trigger,
        ...original,
        ...(deliveryId === null ? {} : { deliveryId }),
      });
    }
    const { tasks } = yield* service.list();
    let occurrenceQueries = 0;
    const readScoped = (scope: typeof tasks) =>
      service.reliability(scope).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          if (statement.compile()[0].includes("WITH occurrences AS")) occurrenceQueries += 1;
          return Effect.succeed(statement);
        }),
        Effect.map(
          (entries) => new Map(entries.map((entry) => [entry.taskId, entry.lastFailedOccurrence])),
        ),
      );
    const read = readScoped(tasks);
    assert.deepEqual(yield* read, expected);
    assert.equal(occurrenceQueries, 1);
    assert.deepEqual(
      yield* readScoped(tasks.filter((task) => task.id === "task:manual")),
      new Map([["task:manual", expected.get("task:manual")]]),
    );
    assert.equal(occurrenceQueries, 2);
    assert.deepEqual(yield* readScoped([]), new Map());
    assert.equal(occurrenceQueries, 2);
    assert.deepEqual(yield* read, expected);
    // Two persisted dispatch kinds for one start do not establish either identity.
    yield* addRun("task:scheduled", `${Date.parse(startedAt)}:manual`, 3);
    assert.deepEqual((yield* read).get("task:scheduled"), { status: "unknown", startedAt });
  }).pipe(
    Effect.provide(
      followerLayer(Layer.mock(ThreadManagementService.ThreadManagementService)({})).pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);

it.effect("a restart finds each trigger's run again and records how it ended", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const startedAt = "2026-11-12T17:44:47.869Z";
    const startedMs = Date.parse(startedAt);
    const threadId = ThreadId.make("thread:resumed");
    const release = yield* Deferred.make<void>();
    const followed = {
      "task:scheduled": `scheduled-task-message:task:scheduled:${startedMs}:scheduled`,
      "task:manual": `scheduled-task-message:task:manual:${startedMs}:manual`,
      "task:webhook": "scheduled-task-message:task:webhook:webhook:delivery-1",
    };
    const matched = `scheduled-task-message:task:matched:${startedMs}:scheduled`;
    for (const id of [...Object.keys(followed), "task:matched", "task:lost"]) {
      yield* insertRow(sql, { id, next: null, enabled: 1, status: "succeeded" }, startedAt);
      yield* sql`
        UPDATE scheduled_tasks
        SET last_run_at = ${startedAt},
            last_run_webhook_delivery_id = ${id === "task:webhook" ? "delivery-1" : null}
        WHERE task_id = ${id}
      `;
    }
    for (const messageId of [...Object.values(followed), matched]) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${messageId}, ${threadId}, ${`run:${messageId}`}, 'user', 0, ${startedAt}, ${startedAt}, '{}')
      `;
    }
    // Already recorded as the clean success it was, so there is nothing to follow.
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${`run:${matched}`}, ${threadId}, 1, 'codex', 'completed', ${startedAt}, '{}')
    `;
    const layer = followerLayer(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(threadShell(ProjectId.make("project:test"))),
        getProjectThreadRecords: () =>
          Effect.succeed({
            runs: Object.values(followed).map((userMessageId) => ({
              id: `run:${userMessageId}`,
              status: "failed",
              rootNodeId: "node:root",
              userMessageId,
              completedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
            })),
            messages: Object.values(followed).map((id) => ({ id, runId: `run:${id}` })),
            turnItems: Object.values(followed).map((id) => ({
              type: "error",
              status: "failed",
              runId: `run:${id}`,
              nodeId: "node:root",
              failure: { message: PREPARATION_FAILURE },
            })),
          } as never),
        waitForThread: (input) =>
          Deferred.await(release).pipe(
            Effect.as({
              threadId: input.threadId,
              run: { id: input.runId, status: "failed", rootNodeId: "node:root" },
              timedOut: false,
            } as never),
          ),
      }),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const pending = (yield* service.list()).tasks
        .filter((task) => task.runInProgressSince !== undefined)
        .map((task) => task.id)
        .toSorted();
      assert.deepEqual(pending, ["task:manual", "task:scheduled", "task:webhook"]);
      const settled = yield* service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks),
        Stream.filter((tasks) => tasks.every((task) => task.runInProgressSince === undefined)),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Deferred.succeed(release, undefined);
      const recorded = Object.fromEntries(
        Option.getOrThrow(yield* Fiber.join(settled)).map((task) => [
          task.id,
          [task.lastRunStatus, task.lastRunError],
        ]),
      );
      assert.deepEqual(recorded, {
        "task:scheduled": ["failed", PREPARATION_FAILURE],
        "task:manual": ["failed", PREPARATION_FAILURE],
        "task:webhook": ["failed", PREPARATION_FAILURE],
        "task:matched": ["succeeded", null],
        // No message to follow: left as it was.
        "task:lost": ["succeeded", null],
      });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

// #69: a task MCP saved to run in its folder because the folder was not a repository.
it.effect.each([
  { name: "refuses an unbound MCP task", git: "folder", dispatch: "refused" },
  {
    name: "refuses an MCP task whose parent folder became a repository",
    git: "parent",
    dispatch: "refused",
  },
  {
    name: "refuses an MCP task later edited in Settings",
    git: "folder",
    editedInSettings: true,
    dispatch: "refused",
  },
  { name: "runs a bound task", git: "folder", bound: true, dispatch: "sent" },
  { name: "runs a task whose folder was chosen in Settings", git: "folder", source: "web" },
  { name: "runs a task in a scratch project", git: "folder", scratch: true },
  { name: "runs a task whose folder is still not a repository", git: "none" },
] as const)("a saved project-folder workspace in a folder that became a repository $name", (row) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sql = yield* SqlClient.SqlClient;
    const candidates =
      (yield* HostProcess.Platform) === "win32"
        ? [NodeOS.tmpdir()]
        : [NodeOS.tmpdir(), "/var/tmp", "/dev/shm", "/tmp"];
    let tempDirectory: string | undefined;
    for (const candidate of new Set(candidates)) {
      if ((yield* findGitEntry(candidate)) === null) {
        tempDirectory = candidate;
        break;
      }
    }
    if (tempDirectory === undefined) {
      throw new Error("Could not find a temporary directory outside a Git repository.");
    }
    const parent = yield* fileSystem.makeTempDirectoryScoped({
      directory: tempDirectory,
      prefix: "scheduled-root-",
    });
    const root = path.join(parent, "project");
    yield* fileSystem.makeDirectory(root);
    if (row.git !== "none") {
      yield* fileSystem.makeDirectory(path.join(row.git === "parent" ? parent : root, ".git"));
    }
    const projectId = ProjectId.make("project:repo");
    yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, 'Repo', ${root}, '[]', '', '')
    `;
    const dispatched = yield* Ref.make<"launched" | "sent" | "refused">("refused");
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Ref.set(dispatched, "launched").pipe(
                Effect.as({ threadId: ThreadId.make("thread:launched") } as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: () => Ref.set(dispatched, "sent").pipe(Effect.as({} as never)),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            getProjectThreadRecords: () =>
              Effect.succeed({ runs: [], messages: [], turnItems: [] } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed("scratch" in row),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input: ScheduledTaskUpsertInput = {
        id: ScheduledTaskId.make("task:repo"),
        title: "Nightly notes",
        prompt: "Update the notes",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: "bound" in row ? ThreadId.make("thread:bound") : null,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "source" in row ? row.source : "mcp",
      };
      const { task } = yield* service.upsert(input);
      if ("editedInSettings" in row) {
        const edited = yield* service.upsert({ ...input, title: "Renamed", creationSource: "web" });
        assert.equal(edited.task.creationSource, "mcp");
      }
      const result = yield* service.runNow({ id: task.id });
      assert.equal(
        yield* Ref.get(dispatched),
        "dispatch" in row ? row.dispatch : "launched",
        result.task.lastRunError ?? JSON.stringify(result.task),
      );
      if ("dispatch" in row && row.dispatch === "refused") {
        assert.equal(result.task.lastRunStatus, "failed");
        assert.equal(result.task.runCount, 1);
        assert.include(
          result.task.lastRunError,
          row.git === "parent"
            ? `inside the Git repository at ${parent} (${path.join(parent, ".git")})`
            : `${root} is now a Git repository (${path.join(root, ".git")})`,
        );
      } else {
        assert.equal(result.task.runInProgressSince, result.task.lastRunAt);
      }
    }).pipe(Effect.provide(layer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        NodeServices.layer,
        Layer.succeed(HostProcess.Platform, HostProcess.Platform.defaultValue()),
      ),
    ),
  ),
);

it.effect("a one-time task is removed once its turn completes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const projectId = ProjectId.make("project:test");
    const ended = yield* Deferred.make<void>();
    const sent = yield* Ref.make("");
    const run = {
      id: "run:1",
      status: "completed",
      rootNodeId: "node:root",
      completedAt: DateTime.makeUnsafe("2026-11-01T07:02:00.000Z"),
    };
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) => Ref.set(sent, input.messageId).pipe(Effect.as({} as never)),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            getProjectThreadRecords: () =>
              Effect.map(
                Ref.get(sent),
                (userMessageId) => ({ runs: [{ ...run, userMessageId }] }) as never,
              ),
            waitForThread: (input) =>
              Deferred.await(ended).pipe(
                Effect.as({ threadId: input.threadId, run, timedOut: false } as never),
              ),
          }),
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
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:once"),
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
        projectId,
        threadId: ThreadId.make("thread:once"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const dispatched = service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter((current) => current?.runInProgressSince !== undefined),
        Stream.runHead,
      );
      const removed = service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks.every((candidate) => candidate.id !== task.id)),
        Stream.runHead,
      );
      const recorded = yield* Effect.forkChild(dispatched);
      const gone = yield* Effect.forkChild(removed);
      yield* TestClock.adjust("2 minutes");
      // The dispatch alone keeps it: the turn can still fail.
      const pending = Option.getOrThrow(yield* Fiber.join(recorded));
      assert.isNull(pending?.nextRunAt);
      assert.equal(pending?.lastRunStatus, "never");
      yield* Deferred.succeed(ended, undefined);
      yield* Fiber.join(gone);
      assert.lengthOf((yield* service.list()).tasks, 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a paused one-time task run by hand before its time is kept", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const projectId = ProjectId.make("project:test");
    const ended = yield* Deferred.make<void>();
    const outcomeRead = yield* Deferred.make<void>();
    const sent = yield* Ref.make("");
    const run = {
      id: "run:1",
      status: "completed",
      rootNodeId: "node:root",
      completedAt: DateTime.makeUnsafe("2026-11-01T07:00:01.000Z"),
    };
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) => Ref.set(sent, input.messageId).pipe(Effect.as({} as never)),
            getThreadShell: () => Effect.succeed(threadShell(projectId)),
            getProjectThreadRecords: () =>
              Effect.map(
                Ref.get(sent),
                (userMessageId) => ({ runs: [{ ...run, userMessageId }] }) as never,
              ),
            waitForThread: (input) =>
              Deferred.await(ended).pipe(
                Effect.tap(() => Deferred.succeed(outcomeRead, undefined)),
                Effect.as({ threadId: input.threadId, run, timedOut: false } as never),
              ),
          }),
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
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:paused-once"),
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T08:00:00.000Z" },
        projectId,
        threadId: ThreadId.make("thread:once"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.setEnabled({ id: task.id, enabled: false });
      yield* service.runNow({ id: task.id });
      yield* Deferred.succeed(ended, undefined);
      yield* Deferred.await(outcomeRead);
      yield* TestClock.adjust("1 second");
      const [kept] = (yield* service.list()).tasks;
      assert.equal(kept?.id, task.id);
      assert.equal(kept?.runCount, 1);
      const resumed = yield* service.setEnabled({ id: task.id, enabled: true });
      assert.equal(resumed.task.nextRunAt, "2026-11-01T08:00:00.000Z");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a bound run follows its thread when promotion moves it mid-send", () =>
  Effect.gen(function* () {
    const scratch = ProjectId.make("project:scratch");
    const promoted = ProjectId.make("project:promoted");
    const sends = yield* Ref.make<Array<{ projectId: ProjectId; commandId: string }>>([]);
    // Saving reads it first. Then the rebind lands, and the promotion commits between the shell
    // read and the retry.
    const shellProjects = yield* Ref.make([promoted, scratch, promoted]);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) =>
              Ref.updateAndGet(sends, (all) => [
                ...all,
                { projectId: input.projectId, commandId: input.commandId },
              ]).pipe(
                Effect.flatMap((all) =>
                  all.length < 3
                    ? Effect.fail(
                        new ThreadManagementService.ThreadManagementThreadNotFoundError({
                          projectId: input.projectId,
                          threadId: input.threadId,
                        }),
                      )
                    : Effect.succeed({} as never),
                ),
              ),
            getThreadShell: () =>
              Ref.modify(shellProjects, ([next, ...rest]) => [threadShell(next ?? promoted), rest]),
          }),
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
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const threadId = ThreadId.make("thread:promoted-during-run");
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:promoted-during-run"),
        title: "Check in",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: promoted,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      const result = yield* service.runNow({ id: task.id });

      assert.equal(result.threadId, threadId);
      const attempts = yield* Ref.get(sends);
      assert.deepEqual(
        attempts.map((attempt) => attempt.projectId),
        [promoted, scratch, promoted],
      );
      assert.equal(new Set(attempts.map((attempt) => attempt.commandId)).size, 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a task saved with a carried-over Ultracode launches its thread without it", () =>
  Effect.gen(function* () {
    const launched = yield* Ref.make<Array<unknown>>([]);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Ref.update(launched, (all) => [...all, input.modelSelection]).pipe(
                Effect.as({
                  threadId: ThreadId.make("thread:ultracode-task"),
                  resumed: false,
                } as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed({ deletedAt: null } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:ultracode");
      yield* service.upsert({
        id,
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        workspaceStrategy: { type: "root" },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
          options: [
            { id: "effort", value: "high" },
            { id: "ultracode", value: true },
          ],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id });
      assert.deepEqual(yield* Ref.get(launched), [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "high" }],
        },
      ]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a fresh-session task launches one thread, then starts each later run fresh in it", () =>
  Effect.gen(function* () {
    const launches = yield* Ref.make(0);
    const sends = yield* Ref.make<Array<{ threadId: ThreadId; freshContext?: boolean }>>([]);
    const launched = ThreadId.make("thread:fresh-session-task");
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Ref.update(launches, (n) => n + 1).pipe(
                Effect.as({ threadId: launched, resumed: false } as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                deletedAt: null,
                archivedAt: null,
                projectId: ProjectId.make("project:test"),
              } as never),
            sendToThread: (input) =>
              Ref.update(sends, (all) => [
                ...all,
                {
                  threadId: input.threadId,
                  ...(input.freshContext === undefined ? {} : { freshContext: input.freshContext }),
                },
              ]).pipe(Effect.as({} as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = {
        id: ScheduledTaskId.make("task:fresh-session"),
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* service.upsert({ ...input, threadMode: "fresh_session" });

      assert.equal((yield* service.runNow({ id: input.id })).threadId, launched);
      // A form opened before the first run saves no thread; the binding stays.
      const { task } = yield* service.upsert({
        ...input,
        threadId: null,
        threadMode: "fresh_session",
      });
      assert.equal(task.threadId, launched);
      assert.equal(task.threadMode, "fresh_session");
      // A client that predates thread modes sends neither; both stay.
      const legacy = yield* service.upsert({ ...input, threadId: null });
      assert.equal(legacy.task.threadId, launched);
      assert.equal(legacy.task.threadMode, "fresh_session");
      yield* service.runNow({ id: input.id });

      assert.equal(yield* Ref.get(launches), 1);
      assert.deepEqual(yield* Ref.get(sends), [{ threadId: launched, freshContext: true }]);
      // Its thread stays in the old project, so moving the task leaves it for a new one.
      const moved = yield* service.upsert({
        ...input,
        projectId: ProjectId.make("project:moved"),
        threadId: launched,
      });
      assert.equal(moved.task.threadId, null);
      assert.equal(moved.task.threadMode, "fresh_session");
      const unbound = yield* service.upsert({ ...input, threadMode: "new_thread" });
      assert.equal(unbound.task.threadId, null);
      // Clearing the thread keeps the mode, so the next run starts a thread for later runs.
      yield* service.upsert({ ...input, threadId: launched, threadMode: "continue" });
      const cleared = yield* service.upsert({
        ...input,
        threadId: null,
        unbindThread: true,
        threadMode: "continue",
      });
      assert.equal(cleared.task.threadId, null);
      assert.equal(cleared.task.threadMode, "continue");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a first run binding after filing follows the thread's committed project", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:scratch");
    const target = ProjectId.make("project:filed");
    const threadId = ThreadId.make("thread:filed-before-binding");
    let scratchDeleted = false;
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              sql`
                INSERT INTO orchestration_v2_projection_threads
                  (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
                VALUES (${threadId}, ${target}, 'Filed', 'codex', 'full-access', 'default', '', '', '{}')
              `.pipe(Effect.orDie, Effect.as({ threadId, resumed: false } as never)),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(threadShell(target)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: (id, options) =>
              Effect.succeed(
                id === projectId && (!scratchDeleted || options?.includeDeleted === true),
              ),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* tasks.upsert({
        id: ScheduledTaskId.make("task:filed-before-binding"),
        title: "Bound",
        prompt: "Check in",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadMode: "continue",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* tasks.runNow({ id: task.id });
      const saved = (yield* tasks.list()).tasks.find((candidate) => candidate.id === task.id);
      assert.equal(saved?.threadId, threadId);
      assert.equal(saved?.projectId, target);
      scratchDeleted = true;
      const stale = yield* tasks.upsert({ ...task, title: "Edited after source deletion" });
      assert.equal(stale.task.threadId, threadId);
      assert.equal(stale.task.projectId, target);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a refused dispatch records its refusal, and opaque causes stay generic", () =>
  Effect.gen(function* () {
    const refusal = "Thread thread:refused was stopped.";
    const refused = (cause: unknown) =>
      new OrchestratorDispatchError({
        commandId: CommandId.make("command:refused"),
        commandType: "message.dispatch",
        cause,
      });
    const generic = refused(undefined).message;
    const cases = [
      [refusal, refusal],
      ["   ", generic],
      [new Error("private-nested-secret"), generic],
    ] as const;
    const failure = yield* Ref.make<unknown>(undefined);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(threadShell(ProjectId.make("project:test"))),
            sendToThread: () =>
              Ref.get(failure).pipe(Effect.flatMap((cause) => Effect.fail(refused(cause)))),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:refused"),
        title: "Refused dispatch",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        threadId: ThreadId.make("thread:refused"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      for (const [cause, expected] of cases) {
        yield* Ref.set(failure, cause);
        const result = yield* service.runNow({ id: task.id });
        assert.equal(result.task.lastRunStatus, "failed");
        assert.equal(result.task.lastRunError, expected);
      }
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a first run whose thread was deleted before it bound removes the task", () =>
  Effect.gen(function* () {
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Effect.succeed({
                threadId: ThreadId.make("thread:deleted"),
                resumed: false,
              } as never),
          }),
          // Deleted before the binding landed, so its cleanup found no task to remove.
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({ deletedAt: DateTime.makeUnsafe("2026-11-03T00:00:00Z") } as never),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:thread-deleted-mid-launch"),
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        threadMode: "continue",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      assert.deepEqual((yield* service.list()).tasks, []);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["recreated under the same id", "moved to another project"] as const)(
  "a first run never binds its thread to a task %s",
  (change) =>
    Effect.gen(function* () {
      const launching = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: () =>
                Deferred.succeed(launching, undefined).pipe(
                  Effect.andThen(Deferred.await(proceed)),
                  Effect.as({
                    threadId: ThreadId.make("thread:old-generation"),
                    resumed: false,
                  } as never),
                ),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            NodeCrypto.layer,
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const input = {
          id: ScheduledTaskId.make("task:recreated-mid-launch"),
          title: "Triage",
          prompt: "Triage new issues",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: ProjectId.make("project:test"),
          threadMode: "fresh_session",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        } as const;
        yield* service.upsert(input);
        const run = yield* Effect.forkChild(service.runNow({ id: input.id }));
        yield* Deferred.await(launching);
        if (change === "recreated under the same id") {
          yield* service.delete({ id: input.id });
          yield* TestClock.adjust("1 second");
          yield* service.upsert(input);
        } else {
          yield* service.upsert({ ...input, projectId: ProjectId.make("project:moved") });
        }
        yield* Deferred.succeed(proceed, undefined);
        yield* Fiber.await(run);

        const replacement = (yield* service.list()).tasks.find((task) => task.id === input.id);
        assert.equal(replacement?.threadId, null);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("refuses saving an enabled task above the policy ceiling", () =>
  Effect.gen(function* () {
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { maxRuntimeMode: "auto-accept-edits" },
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(threadShell(ProjectId.make("project:test"))),
          }),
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
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const save = (enabled: boolean) =>
        service.upsert({
          id: ScheduledTaskId.make("task:above-ceiling"),
          title: "Nightly",
          prompt: "Check progress",
          enabled,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: ProjectId.make("project:test"),
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
      const refused = yield* save(true).pipe(Effect.flip);
      assert.equal(refused.message, "Example Corp limits threads to Auto-accept edits.");
      assert.lengthOf((yield* service.list()).tasks, 0);
      // A disabled task does not run, so it can still be saved.
      yield* save(false);
      assert.lengthOf((yield* service.list()).tasks, 1);
      // Nor can it be switched back on while its mode is above the ceiling.
      const reenabled = yield* service
        .setEnabled({ id: ScheduledTaskId.make("task:above-ceiling"), enabled: true })
        .pipe(Effect.flip);
      assert.equal(reenabled.message, "Example Corp limits threads to Auto-accept edits.");
      // A task bound to a thread runs in that thread's mode, so its own is not checked.
      const bound = {
        id: ScheduledTaskId.make("task:bound"),
        title: "Follow up",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* service.upsert({ ...bound, threadId: ThreadId.make("thread:bound") });
      // Nor when an edit omits the thread it stays bound to.
      yield* service.upsert(bound);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each(["insert", "rebind", "edit", "first-run"] as const)(
  "a task %s saving across thread filing follows its project",
  (operation) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:filing");
      const projectId = ProjectId.make("project:scratch");
      const target = ProjectId.make("project:filed");
      yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES (${threadId}, ${projectId}, 'Scratch', 'codex', 'full-access', 'default', '', '', '{}')
    `;
      const ready = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      let pause = false;
      const layer = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            NodeCrypto.layer,
            Scheduler.layer,
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(threadShell(projectId)),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () =>
                pause
                  ? Deferred.succeed(ready, undefined).pipe(
                      Effect.andThen(Deferred.await(proceed)),
                      Effect.as(true),
                    )
                  : Effect.succeed(true),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTaskService.ScheduledTaskService;
        const input = {
          id: ScheduledTaskId.make("task:filing"),
          ...(operation === "first-run" ? { threadMode: "continue" as const } : {}),
          title: "Bound",
          prompt: "Check in",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: false },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        } as const;
        if (operation !== "insert") {
          yield* tasks.upsert({ ...input, threadId: operation === "edit" ? threadId : null });
        }
        pause = true;
        const pending = yield* Effect.forkChild(
          tasks.upsert({ ...input, threadId: operation === "first-run" ? null : threadId }),
        );
        yield* Deferred.await(ready);
        yield* tasks.moveThreadTasks({ threadIds: [threadId], projectId: target });
        yield* sql`UPDATE orchestration_v2_projection_threads SET project_id = ${target} WHERE thread_id = ${threadId}`;
        if (operation === "first-run") {
          yield* sql`UPDATE scheduled_tasks SET project_id = ${target}, thread_id = ${threadId} WHERE task_id = ${input.id}`;
        }
        yield* Deferred.succeed(proceed, undefined);
        const { task } = yield* Fiber.join(pending);
        assert.equal(task.threadId, threadId);
        assert.equal(task.projectId, target);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("checks a task's destination thread only when the destination changes", () =>
  Effect.gen(function* () {
    const project = ProjectId.make("project:test");
    const otherProject = ProjectId.make("project:other");
    const destination = ThreadId.make("thread:destination");
    const archivedAt = "2026-11-05T00:00:00.000Z";
    const shells = yield* Ref.make<ReadonlyMap<ThreadId, never>>(
      new Map([
        [destination, threadShell(project)],
        [ThreadId.make("thread:archived"), threadShell(project, { archivedAt })],
        [ThreadId.make("thread:deleted"), threadShell(project, { deletedAt: archivedAt })],
        [ThreadId.make("thread:other-project"), threadShell(otherProject)],
      ]),
    );
    const consumed = yield* Ref.make(0);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Ref.get(shells).pipe(Effect.map((all) => all.get(threadId) ?? null)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({
            consume: () => Ref.update(consumed, (count) => count + 1).pipe(Effect.as("secret")),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Scheduler.layer,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:destination");
      const save = (
        threadId: ThreadId,
        schedule: ScheduledTaskUpsertInput["schedule"] = { type: "interval", everyMs: 60_000 },
      ) =>
        service.upsert({
          id,
          title: "Follow up",
          prompt: "Check progress",
          enabled: true,
          schedule,
          projectId: project,
          threadId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });

      for (const [threadId, message] of [
        ["thread:missing", "That thread no longer exists."],
        ["thread:deleted", "That thread no longer exists."],
        ["thread:archived", "That thread is archived. Unarchive it or pick another destination."],
        ["thread:other-project", "That thread belongs to a different project."],
      ] as const) {
        const refused = yield* save(ThreadId.make(threadId)).pipe(Effect.flip);
        assert.equal(refused.message, message);
      }
      assert.lengthOf((yield* service.list()).tasks, 0);

      // A rejected save must not burn a one-shot secret.
      yield* save(ThreadId.make("thread:missing"), {
        type: "webhook",
        signature: {
          header: "x-signature",
          encoding: "hex",
          prefix: "",
          secretRef: SecretRef.make("secret-ref:00000000000000000000000000000001"),
        },
      }).pipe(Effect.flip);
      assert.equal(yield* Ref.get(consumed), 0);

      yield* save(destination);
      // A task whose thread was archived later stays editable.
      yield* Ref.update(shells, (all) =>
        new Map(all).set(destination, threadShell(project, { archivedAt })),
      );
      assert.equal((yield* save(destination)).task.threadId, destination);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a run interrupted right after it reserves the task does not block the next run", () =>
  Effect.gen(function* () {
    const launches = yield* Ref.make(0);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Ref.update(launches, (n) => n + 1).pipe(
                Effect.as({ threadId: ThreadId.make("thread:launched"), resumed: false } as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:interrupted-reservation"),
        title: "Check in",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      // The reservation is the first Set.add of the task id; interrupt the run right there.
      const add = Set.prototype.add;
      let interrupted = false;
      const first = yield* Effect.gen(function* () {
        using _reserve = vi.spyOn(Set.prototype, "add").mockImplementation(function (
          this: Set<unknown>,
          value: unknown,
        ) {
          const result = add.call(this, value);
          if (value === task.id && !interrupted) {
            interrupted = true;
            Fiber.getCurrent()?.interruptUnsafe();
          }
          return result;
        });
        return yield* service
          .runNow({ id: task.id })
          .pipe(Effect.forkChild, Effect.flatMap(Fiber.await));
      });
      assert.isTrue(interrupted);
      assert.isTrue(Exit.hasInterrupts(first));

      const second = yield* service.runNow({ id: task.id });
      assert.equal(second.threadId, ThreadId.make("thread:launched"));
      assert.equal(yield* Ref.get(launches), 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "reliability counts the last 7 days of failed and cancelled runs and the latest error",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-11-13T02:00:00.000Z";
      yield* TestClock.setTime(Date.parse(now));
      const threadId = "thread:history";
      const run = (
        task: string,
        at: string,
        status: string,
        ordinal: number,
        trigger = "scheduled",
      ) =>
        sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${`run:${task}:${at}`}, ${threadId}, ${ordinal}, 'codex', ${status}, ${at},
          ${JSON.stringify({
            userMessageId: `scheduled-task-message:${task}:${Date.parse(at)}:${trigger}`,
          })})
      `;
      const errorItem = (task: string, at: string, message: string) =>
        sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${`item:${task}:${at}`}, ${threadId}, ${`run:${task}:${at}`}, 1, 'error', 'failed',
          ${at}, ${JSON.stringify({ failure: { message } })})
      `;
      for (const id of [
        "task:a",
        "task:folded",
        "task:matched",
        "task:clean",
        "task:hook",
        "task:relay",
      ]) {
        yield* insertRow(sql, { id, next: null, enabled: 1, status: "succeeded" }, now);
      }
      // 10 days old, outside the window.
      yield* run("task:a", "2026-11-03T02:00:00.000Z", "failed", 1);
      yield* run("task:a", "2026-11-11T02:00:00.000Z", "failed", 2);
      yield* errorItem("task:a", "2026-11-11T02:00:00.000Z", "Earlier error");
      yield* run("task:a", "2026-11-12T05:00:00.000Z", "failed", 3);
      yield* errorItem("task:a", "2026-11-12T05:00:00.000Z", "Workspace preparation failed");
      yield* run("task:a", "2026-11-12T06:00:00.000Z", "cancelled", 4, "manual");
      yield* run("task:a", "2026-11-12T07:00:00.000Z", "completed", 5);
      // A webhook run's message id ends `:webhook:delivery:<uuid>`.
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run:hook', ${threadId}, 7, 'codex', 'failed', '2026-11-12T22:00:00.000Z',
          ${JSON.stringify({ userMessageId: "scheduled-task-message:task:hook:webhook:delivery:3f2a-91" })})
      `;
      // A relayed webhook's delivery id is `delivery:relay:<id>`.
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run:relay', ${threadId}, 8, 'codex', 'cancelled', '2026-11-12T23:00:00.000Z',
          ${JSON.stringify({ userMessageId: "scheduled-task-message:task:relay:webhook:delivery:relay:7c1d" })})
      `;
      // A failed dispatch that never created a run leaves only the task row.
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed', last_run_error = 'No such folder',
      last_run_at = '2026-11-12T20:00:00.000Z' WHERE task_id = 'task:folded'`;
      // The same failure is already counted from its run, so the row adds nothing.
      yield* run("task:matched", "2026-11-12T21:00:00.000Z", "failed", 6);
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed', last_run_error = 'Boom',
      last_run_at = '2026-11-12T21:00:00.000Z' WHERE task_id = 'task:matched'`;

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const history = Object.fromEntries(
          (yield* service.reliability()).map((entry) => [entry.taskId, entry.recentFailures]),
        );
        assert.deepEqual(history, {
          "task:a": {
            failed: 2,
            cancelled: 1,
            lastAt: "2026-11-12T06:00:00.000Z",
            lastStatus: "cancelled",
            lastError: "Workspace preparation failed",
          },
          "task:folded": {
            failed: 1,
            cancelled: 0,
            lastAt: "2026-11-12T20:00:00.000Z",
            lastStatus: "failed",
            lastError: "No such folder",
          },
          "task:hook": {
            failed: 1,
            cancelled: 0,
            lastAt: "2026-11-12T22:00:00.000Z",
            lastStatus: "failed",
            lastError: null,
          },
          "task:relay": {
            failed: 0,
            cancelled: 1,
            lastAt: "2026-11-12T23:00:00.000Z",
            lastStatus: "cancelled",
            lastError: null,
          },
          "task:matched": {
            failed: 1,
            cancelled: 0,
            lastAt: "2026-11-12T21:00:00.000Z",
            lastStatus: "failed",
            lastError: null,
          },
        });
      }).pipe(
        Effect.provide(
          followerLayer(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
        ),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a fixed-time run a restart interrupted before dispatch still sends its prompt within the grace period",
  () =>
    Effect.gen(function* () {
      const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
        accepted: false,
      });
      assert.deepEqual(launches, ["Run task"]);
      // The fork records a launched run's outcome when it settles, not at launch.
      assert.notEqual(row?.last_run_status, "failed");
      assert.equal(row?.next_run_at, nextSlotIso);
      assert.equal(row?.run_count, 1);
    }),
);

it.effect("a fixed-time run a restart interrupted after dispatch is not sent again", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: true,
    });
    assert.deepEqual(launches, []);
    assert.equal(row?.last_run_status, "failed");
    assert.equal(row?.next_run_at, nextSlotIso);
    assert.equal(row?.run_count, 1);
  }),
);

it.effect(
  "a fixed-time manual run interrupted before dispatch does not re-fire an already-completed slot",
  () =>
    Effect.gen(function* () {
      const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
        accepted: false,
        slotAlreadyCompleted: true,
      });
      assert.deepEqual(launches, []);
      assert.equal(row?.last_run_status, "failed");
      assert.equal(row?.next_run_at, nextSlotIso);
      assert.equal(row?.run_count, 2);
    }),
);

it.effect("a launch that fails because the project is gone records that reason", () =>
  Effect.gen(function* () {
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Effect.fail(
                new ThreadLaunchService.ThreadLaunchError({
                  operation: "resolve-project",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  cause: "Project no longer exists.",
                }),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:orphaned");
      yield* service.upsert({
        id,
        title: "Nightly triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:removed"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMode: "new_thread",
      } as const);
      const { task } = yield* service.runNow({ id });

      assert.equal(task.lastRunStatus, "failed");
      assert.equal(task.lastRunError, "Project no longer exists.");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
