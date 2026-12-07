import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ScheduledTaskUpsertInput,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type ScheduledTask,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  scheduledDeliveryDigest,
  scheduledTaskCommandId,
  scheduledTaskMessageId,
} from "./ScheduledStartupVerification.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

// The scheduled-task delivery path end to end: the scheduler's dispatch, the orchestrator's queue,
// and provider turn start, with a recording provider in place of a live one.
const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const threadId = ThreadId.make("thread:scheduled-startup");
const projectId = ProjectId.make("project:scheduled-startup");
const decodeTask = Schema.decodeEffect(ScheduledTaskUpsertInput);
const originalPrompt = `Check the four tasks. ${"🧪".repeat(2300)} original-end`;

const recordingAdapter = (
  cwd: string,
  turns: Array<ProviderAdapter.ProviderAdapterV2TurnInput>,
) => {
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities: ClaudeProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId: appThreadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${appThreadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              turns.push(turn);
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  return adapter;
};

/** The harness and the real scheduler on one database, as the server runs them. */
const makeLayer = (input: {
  readonly cwd: string;
  readonly dbPath: string;
  readonly turns: Array<ProviderAdapter.ProviderAdapterV2TurnInput>;
  readonly runEffectWorker: boolean;
}) => {
  const database = SqlitePersistence.layerFromPath(input.dbPath).pipe(
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  );
  const harness = ProviderReplayHarness.layerWithRegistry(
    { name: "scheduled-startup" },
    ProviderAdapterRegistry.layerSingle(recordingAdapter(input.cwd, input.turns)),
    { databaseLayer: database, runEffectWorker: input.runEffectWorker, recoverOnStartup: true },
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Layer.orDie);
  const scheduler = ScheduledTaskService.layer.pipe(
    Layer.provide(ThreadManagementService.layer),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
        ensureTranscript: () => Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
      }),
    ),
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
    ),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
    Layer.provide(Layer.mergeAll(NodeCrypto.layer, Scheduler.layer, database)),
  );
  return scheduler.pipe(Layer.provideMerge(harness), Layer.orDie);
};

const workspace = (name: string) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(name);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dbPath = path.join(yield* fs.makeTempDirectoryScoped(), "state.sqlite");
    return { cwd, dbPath };
  }).pipe(Effect.provide(NodeServices.layer));

const createThread = (cwd: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId,
      title: "Scheduled startup",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
  });

const saveTask = (overrides: Partial<ScheduledTaskUpsertInput> = {}) =>
  Effect.gen(function* () {
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    const input = yield* decodeTask({
      title: "Status check",
      prompt: originalPrompt,
      enabled: true,
      verifyStartup: true,
      schedule: { type: "interval", everyMs: 60_000 },
      projectId,
      threadId,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    const { task } = yield* service.upsert({ ...input, ...overrides });
    return { input, task };
  });

/** The run the scheduler queued for its latest manual fire. */
const runNow = (task: ScheduledTask) =>
  Effect.gen(function* () {
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const ran = yield* service.runNow({ id: task.id });
    const fireKey = `${task.id}:${Date.parse(ran.task.lastRunAt!)}:manual`;
    const messageId = scheduledTaskMessageId(fireKey);
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (candidate) => candidate.userMessageId === messageId,
    );
    assert.isDefined(run);
    return { fireKey, messageId, commandId: scheduledTaskCommandId(fireKey), run: run! };
  });

/** Starts the effect worker and waits until the run leaves startup, either way. */
const startAndSettle = (runId: OrchestrationV2Run["id"]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const settled = yield* eventSink
      .stream({ threadId, afterSequence: yield* eventSink.latestSequence() })
      .pipe(
        Stream.filter(
          ({ event }) =>
            (event.type === "run.updated" &&
              event.payload.id === runId &&
              event.payload.status === "failed") ||
            (event.type === "provider-turn.updated" && event.payload.status === "running"),
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
    yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
    yield* Fiber.join(settled);
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return projection;
  });

const refusalCode = (
  projection: {
    readonly turnItems: ReadonlyArray<{ readonly runId: unknown; readonly type: string }>;
  },
  runId: OrchestrationV2Run["id"],
) => {
  const item = projection.turnItems.find(
    (candidate) => candidate.runId === runId && candidate.type === "error",
  ) as { readonly failure?: { readonly code: string | null } } | undefined;
  return item?.failure?.code ?? null;
};

const scenario = <A, E, R>(
  name: string,
  body: (context: {
    readonly cwd: string;
    readonly turns: Array<ProviderAdapter.ProviderAdapterV2TurnInput>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cwd, dbPath } = yield* workspace(name);
      const turns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      return yield* body({ cwd, turns }).pipe(
        Effect.provide(makeLayer({ cwd, dbPath, turns, runEffectWorker: false })),
      );
    }),
  );

it.effect("an opted-in occurrence starts with exactly what the scheduler first sent", () =>
  scenario("scheduled-startup-verified", ({ cwd, turns }) =>
    Effect.gen(function* () {
      yield* createThread(cwd);
      const { input, task } = yield* saveTask();
      assert.equal(task.verifyStartup, true);
      const { run, messageId } = yield* runNow(task);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const message = (yield* orchestrator.getThreadProjection(threadId)).messages.find(
        (candidate) => candidate.id === messageId,
      );
      assert.deepStrictEqual(message?.scheduledDelivery, {
        taskCreatedAt: task.createdAt,
        textSha256: scheduledDeliveryDigest(originalPrompt),
      });
      // Editing the task after dispatch changes later occurrences, not this one.
      yield* (yield* ScheduledTaskService.ScheduledTaskService).upsert({
        ...input,
        id: task.id,
        prompt: "Edited after dispatch.",
      });
      const projection = yield* startAndSettle(run.id);
      assert.equal(projection.runs.find((candidate) => candidate.id === run.id)?.status, "running");
      assert.lengthOf(turns, 1);
      assert.include(JSON.stringify(turns[0]), "original-end");
      assert.include(JSON.stringify(turns[0]), "🧪".repeat(2300));
      assert.notInclude(JSON.stringify(turns[0]), "Edited after dispatch.");
    }),
  ),
);

it.effect("a task paused after dispatch refuses its run before the provider starts", () =>
  scenario("scheduled-startup-disabled", ({ cwd, turns }) =>
    Effect.gen(function* () {
      yield* createThread(cwd);
      const { input, task } = yield* saveTask();
      const { run } = yield* runNow(task);
      yield* (yield* ScheduledTaskService.ScheduledTaskService).upsert({
        ...input,
        id: task.id,
        enabled: false,
      });
      const projection = yield* startAndSettle(run.id);
      assert.equal(projection.runs.find((candidate) => candidate.id === run.id)?.status, "failed");
      assert.equal(refusalCode(projection, run.id), "scheduled-startup:task_disabled");
      assert.lengthOf(turns, 0);
      assert.lengthOf(projection.providerTurns, 0);
    }),
  ),
);

it.effect("a client message posing as an opted-in occurrence is refused as the wrong source", () =>
  scenario("scheduled-startup-wrong-source", ({ cwd, turns }) =>
    Effect.gen(function* () {
      yield* createThread(cwd);
      const { task } = yield* saveTask();
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const fireKey = `${task.id}:1:manual`;
      const forged: OrchestrationV2Command = {
        type: "message.dispatch",
        commandId: scheduledTaskCommandId(fireKey),
        threadId,
        messageId: scheduledTaskMessageId(fireKey),
        scheduledTaskId: task.id,
        scheduledDelivery: {
          taskCreatedAt: task.createdAt,
          textSha256: scheduledDeliveryDigest(originalPrompt),
        },
        text: originalPrompt,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      };
      // What the WebSocket handler does to every client command.
      const sent = ThreadManagementService.withCreationProvenance(forged, {
        createdBy: "user",
        creationSource: "web",
      });
      assert.notProperty(sent, "scheduledDelivery");
      yield* orchestrator.dispatch(sent);
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.userMessageId === scheduledTaskMessageId(fireKey),
      )!;
      const projection = yield* startAndSettle(run.id);
      assert.equal(refusalCode(projection, run.id), "scheduled-startup:source_mismatch");
      assert.lengthOf(turns, 0);
    }),
  ),
);

it.effect("an occurrence whose stored message changed after dispatch is refused", () =>
  scenario("scheduled-startup-edited", ({ cwd, turns }) =>
    Effect.gen(function* () {
      yield* createThread(cwd);
      const { task } = yield* saveTask();
      const { run, messageId } = yield* runNow(task);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const message = (yield* orchestrator.getThreadProjection(threadId)).messages.find(
        (candidate) => candidate.id === messageId,
      )!;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("edit-scheduled-message"),
            type: "message.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...message, text: "Edited after dispatch.", updatedAt: now },
          },
        ],
      });
      const projection = yield* startAndSettle(run.id);
      assert.equal(refusalCode(projection, run.id), "scheduled-startup:digest_mismatch");
      assert.lengthOf(turns, 0);
    }),
  ),
);

it.effect("replaying the original command with different data still sends the original", () =>
  scenario("scheduled-startup-replay", ({ cwd, turns }) =>
    Effect.gen(function* () {
      yield* createThread(cwd);
      const { task } = yield* saveTask();
      const { run, messageId, commandId } = yield* runNow(task);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        scheduledTaskId: task.id,
        scheduledDelivery: {
          taskCreatedAt: task.createdAt,
          textSha256: scheduledDeliveryDigest("Different data under the accepted command ID"),
        },
        text: "Different data under the accepted command ID",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "system",
        creationSource: "server",
      });
      const projection = yield* startAndSettle(run.id);
      assert.equal(projection.runs.find((candidate) => candidate.id === run.id)?.status, "running");
      assert.lengthOf(projection.runs, 1);
      assert.lengthOf(turns, 1);
      assert.include(JSON.stringify(turns[0]), "original-end");
      assert.notInclude(JSON.stringify(turns[0]), "Different data");
    }),
  ),
);

it.effect("a task that did not opt in starts as before, without a recorded delivery", () =>
  scenario("scheduled-startup-legacy", ({ cwd, turns }) =>
    Effect.gen(function* () {
      yield* createThread(cwd);
      const { input, task } = yield* saveTask({ verifyStartup: false });
      assert.isUndefined(task.verifyStartup);
      const { run, messageId } = yield* runNow(task);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const message = (yield* orchestrator.getThreadProjection(threadId)).messages.find(
        (candidate) => candidate.id === messageId,
      );
      assert.isUndefined(message?.scheduledDelivery);
      yield* (yield* ScheduledTaskService.ScheduledTaskService).upsert({
        ...input,
        id: task.id,
        verifyStartup: false,
        enabled: false,
      });
      const projection = yield* startAndSettle(run.id);
      assert.isNull(refusalCode(projection, run.id));
      assert.equal(projection.runs.find((candidate) => candidate.id === run.id)?.status, "running");
      assert.lengthOf(turns, 1);
    }),
  ),
);

it.effect("an occurrence launched into a new thread is checked against the launch", () =>
  scenario("scheduled-startup-launch", ({ cwd, turns }) =>
    Effect.gen(function* () {
      const { task } = yield* saveTask({ threadId: null });
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const fireKey = `${task.id}:2:manual`;
      const messageId = scheduledTaskMessageId(fireKey);
      // What ThreadLaunchService dispatches for the scheduler's first run of an unbound task.
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: scheduledTaskCommandId(fireKey),
        threadId,
        projectId,
        title: task.title,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
        initialMessage: {
          messageId,
          scheduledTaskId: task.id,
          scheduledDelivery: {
            taskCreatedAt: task.createdAt,
            textSha256: scheduledDeliveryDigest(originalPrompt),
          },
          text: originalPrompt,
          attachments: [],
        },
      });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.userMessageId === messageId,
      )!;
      const projection = yield* startAndSettle(run.id);
      assert.equal(projection.runs.find((candidate) => candidate.id === run.id)?.status, "running");
      assert.lengthOf(turns, 1);
      assert.include(JSON.stringify(turns[0]), "original-end");
    }),
  ),
);

it.effect("after a restart the same occurrence resumes and is checked against its dispatch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cwd, dbPath } = yield* workspace("scheduled-startup-restart");
      const turns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      // Before the restart: dispatched and queued, never started.
      const before = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* createThread(cwd);
          const { task } = yield* saveTask();
          return { task, ...(yield* runNow(task)) };
        }).pipe(Effect.provide(makeLayer({ cwd, dbPath, turns, runEffectWorker: false }))),
      );
      assert.lengthOf(turns, 0);
      // A new server on the same database: the opt-in and the queued run are both still there.
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const listed = (yield* service.list()).tasks.find((item) => item.id === before.task.id);
        assert.equal(listed?.verifyStartup, true);
        const projection = yield* startAndSettle(before.run.id);
        assert.equal(
          projection.runs.find((candidate) => candidate.id === before.run.id)?.status,
          "running",
        );
        assert.lengthOf(projection.runs, 1);
        assert.lengthOf(turns, 1);
        assert.include(JSON.stringify(turns[0]), "original-end");
      }).pipe(Effect.provide(makeLayer({ cwd, dbPath, turns, runEffectWorker: false })));
    }),
  ),
);
