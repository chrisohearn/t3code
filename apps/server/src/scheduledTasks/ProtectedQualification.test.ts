import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ProjectId, ScheduledTaskUpsertInput, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type {
  ThreadManagementSendInput,
  ThreadManagementSendResult,
} from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { ProtectedQualificationPort } from "./ProtectedQualification.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeTask = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect(
  "a bound due occurrence uses the typed handler and replays a lost native send using one command",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-05T07:00:00Z"));
      const sends: ThreadManagementSendInput[] = [];
      const prepared: object[] = [];
      const recorded: object[] = [];
      const clientRequestId = "protected-qualification-" + "a".repeat(64);
      let taskId = "";
      const projectId = ProjectId.make("project");
      const publisher = ThreadId.make("thread:publisher");
      const recipient = ThreadId.make("thread:recipient");
      const nativeRuns = new Map<string, ThreadManagementSendResult>();
      let loseAck = true;

      const dependencies = Layer.mergeAll(
        NodeCrypto.layer,
        ManagedPolicy.layerTest(),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          isNonGitProject: () => Effect.succeed(false),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Scheduler.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({ runs: [], messages: [], turnItems: [] } as never),
          getThreadShell: () =>
            Effect.succeed({
              projectId,
              snoozedUntil: null,
              deletedAt: null,
              archivedAt: null,
            } as never),
          sendToThread: (input) =>
            Effect.sync(() => {
              sends.push(input);
              const existing = nativeRuns.get(input.commandId);
              if (existing) return existing;
              const result = {
                message: { id: input.messageId },
                run: { id: "run-for-" + input.commandId },
                delivery: "queued",
              } as unknown as ThreadManagementSendResult;
              if (input.clientRequestId === clientRequestId) {
                nativeRuns.set(input.commandId, result);
                if (loseAck) {
                  loseAck = false;
                  throw new Error("Lost native acknowledgement after acceptance");
                }
              }
              return result;
            }),
        }),
      );
      const run = Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const created = yield* service.upsert(
          yield* decodeTask({
            commandId: "protected-hourly",
            title: "Hourly publisher",
            prompt: "ordinary publisher occurrence",
            enabled: true,
            projectId,
            threadId: publisher,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            schedule: { type: "interval", everyMs: 3_600_000 },
          }),
        );
        taskId = created.task.id;
        yield* TestClock.adjust("1 hour");
        yield* TestClock.adjust("1 hour");

        expect(prepared).toHaveLength(2);
        expect(prepared[0]).toMatchObject({
          occurrence: {
            taskId,
            publisher,
            recipient,
            occurrenceId: expect.stringMatching(/^scheduled-task:.*:scheduled$/),
          },
        });
        expect(prepared[0]).not.toEqual(prepared[1]);
        expect(recorded).toHaveLength(1);
        expect(nativeRuns.size).toBe(1);
        const successorSends = sends.filter((send) => send.threadId === recipient);
        expect(successorSends).toHaveLength(2);
        expect(successorSends[0]).toMatchObject({
          clientRequestId,
          createdBy: "system",
          creationSource: "server",
          mode: "queue",
          respectSnooze: true,
          scheduledTaskId: taskId,
        });
        expect(successorSends[0]?.senderThreadId).toBeUndefined();
        expect(successorSends[0]?.commandId).toBe(successorSends[1]?.commandId);
      });
      yield* run.pipe(
        Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(dependencies))),
        Effect.provideService(ProtectedQualificationPort, {
          readDescriptor: () => ({
            version: "protected-qualification/v1",
            taskId,
            publisher,
            recipient,
            bridgeRoot: "/fixture",
            bridgeSha256: "0".repeat(64),
          }),
          callBridge: (_descriptor, input) => {
            if ((input as { phase: string }).phase === "prepare") {
              prepared.push(input);
              return Promise.resolve({
                clientRequestId,
                threadId: recipient,
                text: "run approved qualification",
              });
            }
            recorded.push(input);
            return Promise.resolve({ recorded: true });
          },
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
