import { RuntimeModeChangeActor } from "../../../orchestration-v2/DispatchModeLimit.ts";
import { CommandActor } from "../../../orchestration-v2/CommandActor.ts";
import {
  ProviderRequestKind,
  type CommandId,
  MessageId,
  type RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type RunId,
  OrchestratorMcpFailure,
  orchestratorMcpScheduledTaskRunStatus,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { modelSelectionCommandType, withLegacyUltracodeEffort } from "@t3tools/shared/model";

import { invalidOptionSelections } from "../../OrchestratorMcpService.ts";
import { advertisedModel, requireAdvertisedModel } from "../../providerModels.ts";
import { topOfPinnedRunOrderKey } from "@t3tools/shared/pinOrderKey";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PendingApproval from "../../PendingApprovalMcpService.ts";
import * as AutoReviewConfig from "../../../orchestration-v2/ApprovalAutoReviewConfig.ts";
import {
  dispatchFailure,
  assertFullAccess,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import * as ThreadRoles from "../../../persistence/ThreadRoles.ts";
import * as ScratchThreadPromotion from "../../../project/ScratchThreadPromotion.ts";
import { providerOptionDescriptors, refuseAgentModePick } from "../../delegatedTaskModes.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import type * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import { freezeThread, unfreezeThread } from "../../threadFreeze.ts";
import type * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { rejectionText } from "../../../orchestration-v2/runOutput.ts";
import { ThreadToolkit } from "./tools.ts";

const isApprovalKind = Schema.is(ProviderRequestKind);

function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  const characters = Array.from(message.text);
  return {
    queuedRunId: run.id,
    text: characters.slice(0, limit).join(""),
    truncated: characters.length > limit,
  };
}
const configuration = (
  thread: Pick<
    OrchestrationV2ThreadProjection["thread"],
    "id" | "modelSelection" | "scheduledModelSelection" | "runtimeMode" | "interactionMode"
  >,
  role: ThreadRoles.ThreadRoleRecord | undefined,
) => ({
  threadId: thread.id,
  modelSelection: thread.modelSelection,
  ...(thread.scheduledModelSelection == null
    ? {}
    : {
        scheduledModelSelection: {
          modelSelection: thread.scheduledModelSelection.modelSelection,
          afterRunId: thread.scheduledModelSelection.afterRunId,
        },
      }),
  runtimeMode: thread.runtimeMode,
  interactionMode: thread.interactionMode,
  ...(role === undefined
    ? {}
    : { standingRole: role.text, standingRoleSetBy: `${role.updatedBy}, ${role.updatedAt}` }),
});
const withMcpCommandActor = Effect.fn("mcp.withCommandActor")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  return yield* Effect.provideService(
    effect,
    CommandActor,
    McpInvocationContext.mcpCommandActor(scope),
  );
});
const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(withMcpCommandActor, Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

/**
 * Places an agent pin at the top of the Pinned section, as a client pin is placed.
 * Without a key the sidebar sorts the pin below every keyed pin. Ordering is
 * best effort: if the index cannot be read, the pin still lands, keyless.
 */
const topOfPinnedRunKey = Effect.fn("mcp.topOfPinnedRunKey")(function* (
  threads: Pick<ThreadManagement.ThreadManagementService["Service"], "listActiveShellIndex">,
) {
  const index = yield* threads.listActiveShellIndex().pipe(Effect.orElseSucceed(() => null));
  if (index === null) return undefined;
  const pinnedKeys = index.flatMap((entry) => (entry.pinnedAt == null ? [] : [entry.pinOrderKey]));
  return topOfPinnedRunOrderKey(pinnedKeys) ?? undefined;
});

const readQuestion = Effect.fn("mcp.readQuestion")(function* (input: {
  threadId?: ThreadId | undefined;
  requestId: RuntimeRequestId;
}) {
  const context = yield* readThread(input.threadId, ["runtimeRequests", "turnItems"]);
  const request = context.projection.runtimeRequests.find(
    (request) => request.id === input.requestId && request.kind === "user_input",
  );
  const item = context.projection.turnItems.find(
    (item) => item.type === "user_input_request" && item.requestId === input.requestId,
  );
  if (request === undefined || item?.type !== "user_input_request")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  if (request.status !== "pending")
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        request.status === "resolved"
          ? "The user-input request was already answered."
          : `The user-input request is no longer pending (${request.status}).`,
    });
  return { ...context, request, item };
});
/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
// Who answers a thread's messages is environment policy, so it needs full access both ways.
const configureAcknowledgeOnly = Effect.fn("mcp.configureAcknowledgeOnly")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  thread: Pick<
    OrchestrationV2ThreadProjection["thread"],
    "id" | "modelSelection" | "scheduledModelSelection" | "runtimeMode" | "interactionMode"
  >,
  input: {
    readonly acknowledgeOnly?: boolean | undefined;
    readonly modelSelection?: unknown;
    readonly runtimeMode?: unknown;
    readonly applyAt?: unknown;
  },
) {
  yield* McpToolAccess.requireFullAccess("change who answers a thread");
  if (
    input.modelSelection !== undefined ||
    input.runtimeMode !== undefined ||
    input.applyAt !== undefined
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Set acknowledgeOnly separately from modelSelection, runtimeMode and applyAt.",
    });
  }
  const acknowledgeOnly = yield* required(input.acknowledgeOnly, "acknowledgeOnly");
  yield* threads.setAcknowledgeOnly(thread.id, acknowledgeOnly).pipe(Effect.mapError(unavailable));
  return {
    threadId: thread.id,
    modelSelection: thread.modelSelection,
    runtimeMode: thread.runtimeMode,
    interactionMode: thread.interactionMode,
    autoReview: yield* AutoReviewConfig.read(thread.id).pipe(Effect.mapError(unavailable)),
    acknowledgeOnly,
  };
});
const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P, authorize: McpToolAccess.AuthorizeThread) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  t3_approval_log: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const service = yield* PendingApproval.PendingApprovalMcpService;
      return yield* service.list(yield* McpInvocationContext.McpInvocationContext, input);
    }),
  ),
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      if (!tasks.some((task) => task.id === input.taskId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      const { task, threadId } = yield* scheduler
        .runNow({ id: input.taskId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return {
        taskId: task.id,
        threadId,
        ...(threadId === null
          ? {}
          : {
              link: McpInvocationContext.threadLinkFor(scope, threadId),
            }),
        lastRunStatus: orchestratorMcpScheduledTaskRunStatus(task),
        lastRunError: task.lastRunError,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { matches } = yield* threadSearch
        .searchThreads({ ...input, projectId: input.projectId ?? caller?.projectId })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = yield* required(input.targetThreadId, "targetThreadId");
            yield* readThread(targetThreadId);
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId };
          }
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const title = firstLineTitle(input.title);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(title === undefined ? {} : { title }),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) =>
      input.modelSelection === undefined &&
      input.runtimeMode === undefined &&
      input.autoReview === undefined &&
      input.applyAt === undefined &&
      input.acknowledgeOnly === undefined &&
      input.standingRole === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const {
          threads,
          projection: { thread },
        } = yield* readThread(input.threadId);
        return {
          autoReview: yield* AutoReviewConfig.read(thread.id).pipe(Effect.mapError(unavailable)),
          ...configuration(thread, yield* (yield* ThreadRoles.ThreadRoles).get(thread.id)),
          acknowledgeOnly: yield* threads
            .acknowledgeOnly(thread.id)
            .pipe(Effect.mapError(unavailable)),
        };
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const {
          threads,
          projection: { thread },
        } = yield* readThread(input.threadId);
        if (input.autoReview !== undefined) {
          yield* assertFullAccess(yield* readCaller(), "configure approval auto-review");
          if (
            input.modelSelection !== undefined ||
            input.runtimeMode !== undefined ||
            input.applyAt !== undefined ||
            input.acknowledgeOnly !== undefined ||
            input.standingRole !== undefined
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Set autoReview separately from other thread configuration.",
            });
          }
          const autoReview = yield* AutoReviewConfig.write(thread.id, input.autoReview).pipe(
            Effect.mapError(unavailable),
          );
          return {
            ...configuration(thread, yield* (yield* ThreadRoles.ThreadRoles).get(thread.id)),
            autoReview,
          };
        }
        if (input.acknowledgeOnly !== undefined) {
          return yield* configureAcknowledgeOnly(threads, thread, input);
        }
        if (input.standingRole !== undefined) {
          if (
            input.modelSelection !== undefined ||
            input.runtimeMode !== undefined ||
            input.applyAt !== undefined
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Set standingRole separately from modelSelection and runtimeMode.",
            });
          }
          // The role is instructions for another agent, and for the caller's own thread a way
          // to drop its own rules, so only full access writes it. An outside client, an agent
          // for its own thread and an agent for another all meet the same rule.
          yield* McpToolAccess.requireFullAccess("change a thread's standing role");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const roles = yield* ThreadRoles.ThreadRoles;
          // The visible record comes first: a role never changes without a note in the thread.
          const commandId = yield* newCommandId();
          yield* threads
            .dispatch({
              type: "message.dispatch",
              postOnly: true,
              commandId,
              threadId: thread.id,
              ...(scope.thread === undefined ? {} : { senderThreadId: scope.thread.threadId }),
              ...McpInvocationContext.messageSenderFor(scope),
              messageId: MessageId.make(commandId),
              text: `Standing role ${input.standingRole.trim() === "" ? "cleared" : "set"} by ${McpInvocationContext.actorLabel(scope)}.`,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(withMcpCommandActor, Effect.mapError(dispatchFailure));
          yield* roles.set(thread.id, input.standingRole, McpInvocationContext.actorLabel(scope));
          return {
            ...configuration(thread, yield* roles.get(thread.id)),
            autoReview: yield* AutoReviewConfig.read(thread.id).pipe(Effect.mapError(unavailable)),
          };
        }
        if (input.runtimeMode !== undefined) {
          if (input.modelSelection !== undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Set runtimeMode separately from modelSelection.",
            });
          }
          if (input.applyAt !== undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "applyAt schedules a modelSelection; runtimeMode changes only on an idle thread.",
            });
          }
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const actor =
            scope.thread !== undefined
              ? `MCP thread ${scope.thread.threadId}`
              : scope.client !== undefined
                ? `MCP client "${scope.client.label}" (${scope.client.sessionId.slice(0, 8)})`
                : "MCP caller";
          const result = yield* threads
            .dispatch({
              type: "thread.runtime-mode.set",
              threadId: thread.id,
              commandId: yield* newCommandId(),
              runtimeMode: input.runtimeMode,
            })
            .pipe(
              Effect.provideService(RuntimeModeChangeActor, actor),
              Effect.mapError(dispatchFailure),
            );
          return { sequence: result.sequence };
        }
        const modelSelection = yield* required(input.modelSelection, "modelSelection");
        const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        yield* refuseAgentModePick({
          callerRuntimeMode: (yield* readCaller()).limits.runtimeMode,
          picked: modelSelection.options,
          descriptors: providerOptionDescriptors(
            providers.find((provider) => provider.instanceId === modelSelection.instanceId),
          ),
          held:
            thread.modelSelection.instanceId === modelSelection.instanceId
              ? thread.modelSelection.options
              : undefined,
        });
        const type = modelSelectionCommandType(thread.providerInstanceId, modelSelection);
        if (input.applyAt !== undefined && type === "provider.switch") {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `applyAt schedules a model or option change on this thread's provider instance (${thread.providerInstanceId}). Switch to ${modelSelection.instanceId} while the thread is idle.`,
          });
        }
        const applyAt = input.applyAt;
        // A scheduled selection is checked now: a bad one would fail each queued message in turn.
        const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
        if (applyAt !== undefined && Option.isSome(registry)) {
          const provider = (yield* registry.value.getProviders).find(
            (candidate) => candidate.instanceId === modelSelection.instanceId,
          );
          if (provider !== undefined) {
            yield* requireAdvertisedModel(provider, modelSelection.model);
            const descriptors = advertisedModel(provider, modelSelection.model)?.capabilities
              ?.optionDescriptors;
            const invalid = invalidOptionSelections(
              withLegacyUltracodeEffort(descriptors, modelSelection.options) ?? [],
              descriptors,
            );
            if (invalid.length > 0) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `modelSelection.options rejected: ${invalid.join(" ")}`,
              });
            }
          }
        }
        const result = yield* threads
          .dispatch({
            type,
            threadId: thread.id,
            commandId: yield* newCommandId(),
            modelSelection,
            ...(applyAt === undefined ? {} : { applyAt }),
          })
          .pipe(Effect.mapError(dispatchFailure));
        if (applyAt === undefined) return { sequence: result.sequence };
        const scheduled = (yield* readThread(thread.id)).projection.thread.scheduledModelSelection;
        return scheduled == null
          ? { sequence: result.sequence }
          : {
              status: "scheduled" as const,
              afterRunId: scheduled.afterRunId,
              sequence: result.sequence,
            };
      }),
    ),
  ),
  t3_pending_request: McpToolAccess.either(
    (input) => input.action !== "respond",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (input.action === "list") {
          const { projection } = yield* readThread(input.threadId, ["runtimeRequests"]);
          const requests = projection.runtimeRequests
            .filter(
              (request) =>
                request.status === "pending" &&
                (request.kind === "user_input" || isApprovalKind(request.kind)),
            )
            .map((request) => ({
              requestId: request.id,
              kind: request.kind === "user_input" ? ("user_input" as const) : ("approval" as const),
            }));
          return { requestIds: requests.map((request) => request.requestId), requests };
        }
        const requestId = yield* required(input.requestId, "requestId");
        const context = yield* readThread(input.threadId, ["runtimeRequests"]);
        if (
          context.projection.runtimeRequests.some(
            (request) => request.id === requestId && isApprovalKind(request.kind),
          )
        ) {
          const service = yield* PendingApproval.PendingApprovalMcpService;
          return yield* service.read(yield* McpInvocationContext.McpInvocationContext, {
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
            requestId,
          });
        }
        const { item } = yield* readQuestion({ threadId: input.threadId, requestId });
        return { requestId, questions: item.questions };
      }),
    ),
    McpToolAccess.either(
      (input) => input.decision !== undefined,
      McpToolAccess.answersApprovals((input) =>
        Effect.gen(function* () {
          const requestId = yield* required(input.requestId, "requestId");
          if (input.answers !== undefined)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Send a decision or question answers, not both.",
            });
          const service = yield* PendingApproval.PendingApprovalMcpService;
          return yield* service.respond(yield* McpInvocationContext.McpInvocationContext, {
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
            requestId,
            decision: yield* required(input.decision, "decision"),
            ...(input.note === undefined ? {} : { note: input.note }),
          });
        }),
      ),
      writesThread((input) =>
        Effect.gen(function* () {
          const requestId = yield* required(input.requestId, "requestId");
          if (input.note !== undefined)
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "An approval note needs a decision.",
            });
          const answers = yield* required(input.answers, "answers");
          const { threads, projection } = yield* readQuestion({
            threadId: input.threadId,
            requestId,
          });
          const result = yield* threads
            .dispatch({
              type: "runtime-request.respond",
              threadId: projection.thread.id,
              commandId: yield* newCommandId(),
              requestId,
              answers,
            })
            .pipe(withMcpCommandActor, Effect.mapError(dispatchFailure));
          return { sequence: result.sequence };
        }),
      ),
    ),
  ),
  t3_submit_output: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      if (scope.thread === undefined) return yield* unavailable();
      return yield* threads
        .submitRunOutput({
          threadId: scope.thread.threadId,
          commandId: yield* newCommandId(),
          json: input.json,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ThreadManagementRunOutputRejectedError"
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  // The agent wrote the value, so it is told what in it did not fit.
                  message: rejectionText(error),
                })
              : unavailable(),
          ),
        );
    }),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { threads, projection: queued } = yield* readThread(input.threadId, ["runs"], {
          runStatuses: ["queued"],
        });
        const messages = yield* threads
          .getMessagesById(
            queued.thread.id,
            queued.runs.map((run) => run.userMessageId),
          )
          .pipe(Effect.mapError(unavailable));
        const projection = { runs: queued.runs, messages: [...messages.values()] };
        if (input.action === "list") {
          const runs = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const end = cursor + (input.limit ?? 20);
          return {
            items: runs.slice(cursor, end).flatMap((run) => {
              const entry = queueEntry(projection, run.id, 1000);
              return entry === undefined ? [] : [entry];
            }),
            nextCursor: end < runs.length ? end : null,
          };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        return (
          queueEntry(projection, queuedRunId, 16000) ??
          (yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          }))
        );
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const runId = yield* required(input.queuedRunId, "queuedRunId");
        switch (input.action) {
          case "edit": {
            const text = yield* required(input.text, "text");
            const { threads, projection } = yield* readThread(input.threadId);
            // An agent must not turn a person's queued message into a provider sign-out.
            const command = yield* ThreadMessageIntake.withQueuedAttachmentsOnSignOutText({
              type: "queued-run.edit",
              commandId: yield* newCommandId(),
              threadId: projection.thread.id,
              runId,
              text,
            }).pipe(
              Effect.mapError((error) =>
                error._tag === "EnvironmentAuthorizationError"
                  ? new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "A queued message cannot be edited into a provider sign-out.",
                    })
                  : dispatchFailure(error),
              ),
            );
            const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence };
          }
          case "reorder": {
            const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.reorder",
              runId,
              beforeRunId,
            }));
          }
          case "promote_to_steer": {
            const targetRunId = yield* required(input.targetRunId, "targetRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-message.promote-to-steer",
              queuedRunId: runId,
              targetRunId,
            }));
          }
          default:
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.cancel",
              runId,
            }));
        }
      }),
    ),
  ),
  t3_thread_organize: writesThread((input, authorize) =>
    Effect.gen(function* () {
      if (input.action === "freeze") {
        return yield* freezeThread({ threadId: input.threadId, reason: input.reason });
      }
      if (input.action === "unfreeze") {
        return yield* unfreezeThread({
          threadId: input.threadId,
          freshContext: input.freshContext,
        });
      }
      const { threads, projection, caller } = yield* readThread(input.threadId);
      if (input.action === "move") {
        const projectId = yield* required(input.projectId, "projectId");
        const filing = yield* ScratchThreadPromotion.ScratchThreadPromotion;
        const { threadIds } = yield* filing
          .file({ threadId: projection.thread.id, projectId }, authorize)
          .pipe(
            Effect.catchTags({
              ScratchThreadPromotionError: (error) =>
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
                ),
            }),
          );
        return { moved: true as const, threadIds };
      }
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      if (input.action === "settle") {
        return yield* threads
          .settleThread({ ...common, byOwnAgent: caller?.id === projection.thread.id })
          .pipe(Effect.mapError(dispatchFailure));
      }
      let command: OrchestrationV2Command;
      switch (input.action) {
        case "snooze":
          if (input.snoozedUntil === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "snooze requires snoozedUntil.",
            });
          }
          command = { ...common, type: "thread.snooze", snoozedUntil: input.snoozedUntil };
          break;
        case "unsnooze":
        case "unsettle":
          command = { ...common, type: `thread.${input.action}`, reason: "user" };
          break;
        case "mark_unread":
          command = { ...common, type: "thread.mark-unread" };
          break;
        case "pin": {
          // Always send a key, as the client does: the reducer ignores it for a
          // thread that is already pinned, and a projection read before this
          // command can be stale if an unpin commits in between.
          const orderKey = yield* topOfPinnedRunKey(threads);
          command = { ...common, type: "thread.pin", ...(orderKey ? { orderKey } : {}) };
          break;
        }
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
});
