// @effect-diagnostics nodeBuiltinImport:off - the digest is a synchronous SHA-256 of one message.
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ScheduledDelivery,
  type OrchestrationV2StoredEvent,
  type RunId,
  type ScheduledStartupRefusalReason,
  type ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

// Fork. The scheduler names each occurrence's command and message after one fire key, so
// the original dispatch of a run's occurrence is found from its message id alone.
const OCCURRENCE_MESSAGE_PREFIX = "scheduled-task-message:";
const OCCURRENCE_COMMAND_PREFIX = "scheduled-task:";
const CONTINUATION_PREFIX = "scheduled-output-continuation:";
const MAX_LINEAGE = 16;
// One dispatch commits a handful of events; anything larger is not a scheduler dispatch.
const MAX_ORIGINAL_EVENTS = 64;

export const scheduledTaskCommandId = (fireKey: string) =>
  CommandId.make(`${OCCURRENCE_COMMAND_PREFIX}${fireKey}`);
export const scheduledTaskMessageId = (fireKey: string) =>
  MessageId.make(`${OCCURRENCE_MESSAGE_PREFIX}${fireKey}`);

/** The scheduler's follow-up that asks an occurrence's thread for its missing result. */
export const scheduledOutputContinuationMessageId = (
  occurrenceMessageId: MessageId,
  checkpointRevision: number,
) => MessageId.make(`${CONTINUATION_PREFIX}${occurrenceMessageId}:${checkpointRevision}`);

export const scheduledOutputContinuationText = (originalRunId: RunId, checkpointRevision: number) =>
  `Continue the scheduled occurrence for original run ${originalRunId} in this thread. Verify what already happened before repeating any effect. Submit its structured result with the original run_id. For incomplete work, submit checkpoint_revision only for documented forward progress beyond ${checkpointRevision}.`;

/** SHA-256 of the whole text as UTF-8, lowercase hex. */
export const scheduledDeliveryDigest = (text: string) =>
  NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");

const parseContinuation = (messageId: string) => {
  if (!messageId.startsWith(CONTINUATION_PREFIX)) return undefined;
  const rest = messageId.slice(CONTINUATION_PREFIX.length);
  const separator = rest.lastIndexOf(":");
  const revision = rest.slice(separator + 1);
  if (separator <= 0 || !/^\d+$/.test(revision)) return undefined;
  return {
    occurrenceMessageId: MessageId.make(rest.slice(0, separator)),
    revision: Number(revision),
  };
};

/** What decides an occurrence's start, gathered so the decision itself is a pure function. */
export interface ScheduledStartupEvidence {
  readonly threadId: ThreadId;
  /** The message of the run about to start. */
  readonly message: Pick<OrchestrationV2ConversationMessage, "text" | "scheduledTaskId">;
  /** The run at the start of its failover and continuation lineage, and its message. */
  readonly lineageRoot: Pick<OrchestrationV2Run, "id"> | undefined;
  readonly lineageRootMessage:
    | Pick<OrchestrationV2ConversationMessage, "text" | "createdBy">
    | undefined;
  readonly occurrenceMessageId: MessageId;
  /** Set when the lineage starts at the scheduler's follow-up asking for a missing result. */
  readonly continuation: { readonly revision: number } | undefined;
  /** The occurrence message as it is stored now. */
  readonly storedOccurrenceMessage: Pick<OrchestrationV2ConversationMessage, "text"> | undefined;
  readonly receipt: CommandReceiptStore.CommandReceiptV2 | undefined;
  readonly originalEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
  readonly task:
    | {
        readonly enabled: boolean;
        readonly verifyStartup: boolean;
        readonly createdAt: string;
      }
    | null
    | undefined;
}

export type ScheduledStartupDecision =
  | { readonly _tag: "NotRequired" }
  | {
      readonly _tag: "Verified";
      readonly taskId: ScheduledTaskId;
      readonly originalRunId: RunId;
      readonly delivery: OrchestrationV2ScheduledDelivery;
    }
  | { readonly _tag: "Refused"; readonly reason: ScheduledStartupRefusalReason };

const refused = (reason: ScheduledStartupRefusalReason): ScheduledStartupDecision => ({
  _tag: "Refused",
  reason,
});

const occurrenceCommandId = (occurrenceMessageId: MessageId) =>
  occurrenceMessageId.startsWith(OCCURRENCE_MESSAGE_PREFIX)
    ? CommandId.make(
        OCCURRENCE_COMMAND_PREFIX + occurrenceMessageId.slice(OCCURRENCE_MESSAGE_PREFIX.length),
      )
    : undefined;

/**
 * Checks a run against its occurrence's original dispatch: the scheduler's accepted command, the
 * message and run that command created, the digest it stamped, and the task as it is now. A
 * completed run, a submitted result or a recorded occurrence never admits a start on its own.
 */
export function judgeScheduledStartup(
  evidence: ScheduledStartupEvidence,
): ScheduledStartupDecision {
  const commandId = occurrenceCommandId(evidence.occurrenceMessageId);
  const receipt =
    commandId !== undefined &&
    evidence.receipt?.commandId === commandId &&
    evidence.receipt.status === "accepted" &&
    evidence.receipt.threadId === evidence.threadId &&
    (evidence.receipt.commandType === "message.dispatch" ||
      evidence.receipt.commandType === "thread.create")
      ? evidence.receipt
      : undefined;
  // Only what the original command committed counts; later writes under the same id do not.
  const original =
    receipt === undefined || evidence.originalEvents.length > MAX_ORIGINAL_EVENTS
      ? []
      : evidence.originalEvents.filter(
          (stored) =>
            stored.commandId === commandId &&
            stored.sequence <= receipt.resultSequence &&
            stored.event.threadId === evidence.threadId,
        );
  const originalMessage = original.flatMap(({ event }) =>
    event.type === "message.updated" &&
    event.payload.id === evidence.occurrenceMessageId &&
    event.payload.role === "user"
      ? [event.payload]
      : [],
  )[0];
  const delivery = originalMessage?.scheduledDelivery;
  if (delivery === undefined && evidence.task?.verifyStartup !== true)
    return { _tag: "NotRequired" };

  if (originalMessage === undefined) return refused("source_unavailable");
  const taskId = originalMessage.scheduledTaskId;
  if (
    delivery === undefined ||
    taskId === undefined ||
    originalMessage.threadId !== evidence.threadId ||
    (evidence.message.scheduledTaskId !== undefined && evidence.message.scheduledTaskId !== taskId)
  )
    return refused("source_mismatch");
  const createdRuns = original.flatMap(({ event }) =>
    event.type === "run.created" && event.payload.userMessageId === evidence.occurrenceMessageId
      ? [event.payload.id]
      : [],
  );
  const originalRunId = createdRuns.length === 1 ? createdRuns[0] : undefined;
  if (originalRunId === undefined) return refused("source_mismatch");
  // A follow-up continues the occurrence in its own run, written by the scheduler, not a client.
  if (
    evidence.continuation === undefined
      ? evidence.lineageRoot?.id !== originalRunId
      : evidence.lineageRootMessage?.createdBy !== "system"
  )
    return refused("source_mismatch");

  if (evidence.task === null || evidence.task === undefined) return refused("task_missing");
  if (evidence.task.createdAt !== delivery.taskCreatedAt) return refused("task_replaced");
  if (!evidence.task.enabled) return refused("task_disabled");

  const matches = (text: string | undefined) =>
    text !== undefined && scheduledDeliveryDigest(text) === delivery.textSha256;
  if (!matches(originalMessage.text) || !matches(evidence.storedOccurrenceMessage?.text))
    return refused("digest_mismatch");
  const continuationText =
    evidence.continuation === undefined
      ? undefined
      : scheduledOutputContinuationText(originalRunId, evidence.continuation.revision);
  if (continuationText !== undefined && evidence.lineageRootMessage?.text !== continuationText)
    return refused("digest_mismatch");
  // A message that names the task claims to be its delivery, so it must carry what was sent.
  // Restart and usage-limit continuations carry the server's own note instead.
  if (
    evidence.message.scheduledTaskId !== undefined &&
    (continuationText === undefined
      ? !matches(evidence.message.text)
      : evidence.message.text !== continuationText)
  )
    return refused("digest_mismatch");
  return { _tag: "Verified", taskId, originalRunId, delivery };
}

const lineageParent = (run: OrchestrationV2Run) =>
  run.failoverOfRunId ??
  run.restartContinuationOfRunId ??
  run.usageLimitContinuationOfRunId ??
  run.manualContinuationOfRunId;

/** The run whose message started this run's lineage, or undefined when a link is missing. */
function lineageRoot(
  run: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | undefined {
  let current = run;
  for (let hops = 0; hops < MAX_LINEAGE; hops++) {
    const parentId = lineageParent(current);
    if (parentId === undefined) return current;
    const parent = runs.find((candidate) => candidate.id === parentId);
    if (parent === undefined) return undefined;
    current = parent;
  }
  return undefined;
}

export interface ScheduledStartupVerifierShape {
  /** Reads nothing for a run that is not a scheduled occurrence. */
  readonly verify: (input: {
    readonly threadId: ThreadId;
    readonly run: OrchestrationV2Run;
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly message: OrchestrationV2ConversationMessage;
  }) => Effect.Effect<ScheduledStartupDecision>;
}

export class ScheduledStartupVerifier extends Context.Service<
  ScheduledStartupVerifier,
  ScheduledStartupVerifierShape
>()("t3/orchestration-v2/ScheduledStartupVerification/ScheduledStartupVerifier") {}

export const layer = Layer.effect(
  ScheduledStartupVerifier,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const events = yield* EventStore.EventStoreV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;

    const readTask = (taskId: ScheduledTaskId) =>
      sql<{ enabled: number; verify_startup: number | null; created_at: string }>`
        SELECT enabled, verify_startup, created_at FROM scheduled_tasks WHERE task_id = ${taskId}
      `.pipe(
        Effect.map(([row]) =>
          row === undefined
            ? null
            : {
                enabled: row.enabled === 1,
                verifyStartup: row.verify_startup === 1,
                createdAt: row.created_at,
              },
        ),
      );

    const verify: ScheduledStartupVerifierShape["verify"] = Effect.fn(
      "ScheduledStartupVerifier.verify",
    )(function* ({ threadId, run, runs, message }) {
      const root = lineageRoot(run, runs);
      const rootMessageId = root?.userMessageId ?? run.userMessageId;
      const continuation = parseContinuation(rootMessageId);
      const occurrenceMessageId = continuation?.occurrenceMessageId ?? rootMessageId;
      if (
        occurrenceCommandId(occurrenceMessageId) === undefined &&
        message.scheduledTaskId === undefined
      ) {
        return { _tag: "NotRequired" } as const;
      }
      const decide = Effect.gen(function* () {
        const commandId = occurrenceCommandId(occurrenceMessageId);
        const receipt =
          commandId === undefined
            ? undefined
            : Option.getOrUndefined(yield* receipts.getByCommandId(commandId));
        const originalEvents =
          commandId === undefined
            ? []
            : Array.from(
                yield* events
                  .readByCommandId({ commandId })
                  .pipe(Stream.take(MAX_ORIGINAL_EVENTS + 1), Stream.runCollect),
              );
        const originalTaskId = originalEvents.flatMap(({ event }) =>
          event.type === "message.updated" && event.payload.id === occurrenceMessageId
            ? [event.payload.scheduledTaskId]
            : [],
        )[0];
        const taskId = originalTaskId ?? message.scheduledTaskId;
        const task = taskId === undefined ? undefined : yield* readTask(taskId);
        const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
          messageIds: [occurrenceMessageId, rootMessageId],
        });
        return judgeScheduledStartup({
          threadId,
          message,
          lineageRoot: root,
          lineageRootMessage: messages.find((candidate) => candidate.id === rootMessageId),
          occurrenceMessageId,
          continuation,
          storedOccurrenceMessage: messages.find(
            (candidate) => candidate.id === occurrenceMessageId,
          ),
          receipt,
          originalEvents,
          task,
        });
      });
      // A run that looks scheduled and cannot be checked does not start.
      return yield* decide.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Scheduled startup verification could not read its evidence", {
            threadId,
            runId: run.id,
            cause,
          }).pipe(Effect.as(refused("source_unavailable"))),
        ),
      );
    });

    return ScheduledStartupVerifier.of({ verify });
  }),
);
