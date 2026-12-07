import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  judgeScheduledStartup,
  scheduledDeliveryDigest,
  scheduledOutputContinuationText,
  scheduledTaskCommandId,
  scheduledTaskMessageId,
  type ScheduledStartupEvidence,
} from "./ScheduledStartupVerification.ts";

const threadId = ThreadId.make("thread:scheduled");
const taskId = ScheduledTaskId.make("task-1");
const fireKey = `${taskId}:1764000000000:manual`;
const commandId = scheduledTaskCommandId(fireKey);
const messageId = scheduledTaskMessageId(fireKey);
const runId = RunId.make("run:original");
const taskCreatedAt = "2026-12-01T00:00:00.000Z";
// Multi-byte text well past any preview limit, so only a full UTF-8 digest matches.
const text = `Check the four tasks. ${"🧪".repeat(2300)} original-end`;
const delivery = { taskCreatedAt, textSha256: scheduledDeliveryDigest(text) };
const now = DateTime.makeUnsafe("2026-12-07T00:00:00.000Z");

const stored = (
  sequence: number,
  event: { readonly type: string; readonly payload: object },
  options: { readonly commandId?: CommandId; readonly threadId?: ThreadId } = {},
) =>
  ({
    sequence,
    commandId: options.commandId ?? commandId,
    event: {
      id: `event-${sequence}`,
      threadId: options.threadId ?? threadId,
      occurredAt: now,
      ...event,
    },
  }) as unknown as OrchestrationV2StoredEvent;

const messageEvent = (
  sequence: number,
  overrides: Record<string, unknown> = {},
  options?: Parameters<typeof stored>[2],
) =>
  stored(
    sequence,
    {
      type: "message.updated",
      payload: {
        id: messageId,
        threadId,
        runId,
        role: "user",
        text,
        scheduledTaskId: taskId,
        scheduledDelivery: delivery,
        createdBy: "user",
        creationSource: "web",
        ...overrides,
      },
    },
    options,
  );

const runEvent = (sequence: number, id = runId, options?: Parameters<typeof stored>[2]) =>
  stored(
    sequence,
    { type: "run.created", payload: { id, threadId, userMessageId: messageId } },
    options,
  );

const receipt = {
  commandId,
  threadId,
  commandType: "message.dispatch",
  acceptedAt: now,
  resultSequence: 12,
  status: "accepted" as const,
  error: null,
};

const evidence = (overrides: Partial<ScheduledStartupEvidence> = {}): ScheduledStartupEvidence => ({
  threadId,
  message: { text, scheduledTaskId: taskId },
  lineageRoot: { id: runId },
  lineageRootMessage: { text, createdBy: "user" },
  occurrenceMessageId: messageId,
  continuation: undefined,
  storedOccurrenceMessage: { text },
  receipt,
  originalEvents: [messageEvent(10), runEvent(11)],
  task: { enabled: true, verifyStartup: true, createdAt: taskCreatedAt },
  ...overrides,
});

const reason = (input: ScheduledStartupEvidence) => {
  const decision = judgeScheduledStartup(input);
  return decision._tag === "Refused" ? decision.reason : decision._tag;
};

describe("scheduled startup verification", () => {
  it("admits the original occurrence and binds its task, thread, run, message and digest", () => {
    assert.deepStrictEqual(judgeScheduledStartup(evidence()), {
      _tag: "Verified",
      taskId,
      originalRunId: runId,
      delivery,
    });
    // A dispatch into a new thread commits under the launch's thread.create receipt.
    assert.equal(
      reason(evidence({ receipt: { ...receipt, commandType: "thread.create" } })),
      "Verified",
    );
  });

  it("leaves tasks that never opted in alone, and still checks an opted-in occurrence", () => {
    const legacy = [messageEvent(10, { scheduledDelivery: undefined }), runEvent(11)];
    const off = { enabled: true, verifyStartup: false, createdAt: taskCreatedAt };
    assert.equal(reason(evidence({ originalEvents: legacy, task: off })), "NotRequired");
    assert.equal(reason(evidence({ originalEvents: legacy, task: null })), "NotRequired");
    // The stamp on the original dispatch decides, not today's setting.
    assert.equal(reason(evidence({ task: off })), "Verified");
  });

  describe("wrong source", () => {
    it("refuses a message naming an opted-in task that the scheduler never dispatched", () => {
      assert.equal(
        reason(evidence({ receipt: undefined, originalEvents: [] })),
        "source_unavailable",
      );
      assert.equal(
        reason(evidence({ receipt: { ...receipt, status: "rejected" } })),
        "source_unavailable",
      );
      assert.equal(
        reason(evidence({ receipt: { ...receipt, threadId: ThreadId.make("thread:other") } })),
        "source_unavailable",
      );
      assert.equal(
        reason(evidence({ receipt: { ...receipt, commandType: "thread.fork" } })),
        "source_unavailable",
      );
      // Events committed by another command are not this occurrence's dispatch.
      const unrelated = CommandId.make("unrelated-source");
      assert.equal(
        reason(
          evidence({
            originalEvents: [
              messageEvent(10, {}, { commandId: unrelated }),
              runEvent(11, runId, { commandId: unrelated }),
            ],
          }),
        ),
        "source_unavailable",
      );
      // The occurrence's id belongs to the scheduler; another prefix has no original.
      assert.equal(
        reason(evidence({ occurrenceMessageId: MessageId.make("client-message") })),
        "source_unavailable",
      );
    });

    it("refuses an unstamped dispatch under the scheduler's ids, as a client could send", () => {
      assert.equal(
        reason(
          evidence({
            originalEvents: [messageEvent(10, { scheduledDelivery: undefined }), runEvent(11)],
          }),
        ),
        "source_mismatch",
      );
    });

    it("refuses a run, task or thread other than the ones the dispatch created", () => {
      assert.equal(
        reason(evidence({ lineageRoot: { id: RunId.make("run:other") } })),
        "source_mismatch",
      );
      assert.equal(reason(evidence({ lineageRoot: undefined })), "source_mismatch");
      assert.equal(
        reason(evidence({ message: { text, scheduledTaskId: ScheduledTaskId.make("task-2") } })),
        "source_mismatch",
      );
      assert.equal(
        reason(
          evidence({
            originalEvents: [messageEvent(10, { threadId: ThreadId.make("x") }), runEvent(11)],
          }),
        ),
        "source_mismatch",
      );
      assert.equal(reason(evidence({ originalEvents: [messageEvent(10)] })), "source_mismatch");
      assert.equal(
        reason(
          evidence({
            originalEvents: [messageEvent(10), runEvent(11), runEvent(12, RunId.make("b"))],
          }),
        ),
        "source_mismatch",
      );
    });
  });

  describe("offsets", () => {
    it("matches only the digest of the whole delivered text as UTF-8", () => {
      const bytes = Buffer.from(text, "utf8");
      const variants = [
        text.slice(0, -1),
        text.slice(1),
        // A UTF-16 cut through a surrogate pair, and a byte cut through a code point.
        text.slice(0, 23),
        bytes.subarray(0, bytes.length - 2).toString("utf8"),
        `${text} `,
        text.normalize("NFD") === text ? `${text}́` : text.normalize("NFD"),
      ];
      for (const variant of variants) {
        assert.equal(
          reason(evidence({ storedOccurrenceMessage: { text: variant } })),
          "digest_mismatch",
        );
      }
      // A digest of the UTF-16 code units of the same text is not the UTF-8 digest.
      const utf16 = {
        ...delivery,
        textSha256: scheduledDeliveryDigest(Buffer.from(text, "utf16le").toString("latin1")),
      };
      assert.equal(
        reason(
          evidence({
            originalEvents: [messageEvent(10, { scheduledDelivery: utf16 }), runEvent(11)],
          }),
        ),
        "digest_mismatch",
      );
    });

    it("reads only what the dispatch committed, up to its receipt's sequence", () => {
      assert.equal(
        reason(evidence({ receipt: { ...receipt, resultSequence: 10 } })),
        "source_mismatch",
      );
      assert.equal(
        reason(evidence({ receipt: { ...receipt, resultSequence: 9 } })),
        "source_unavailable",
      );
      // A pruned or oversized journal cannot stand in for the dispatch.
      assert.equal(
        reason(
          evidence({
            originalEvents: Array.from({ length: 65 }, (_, index) =>
              index === 0 ? messageEvent(1) : runEvent(index + 1),
            ),
          }),
        ),
        "source_unavailable",
      );
    });
  });

  describe("edit", () => {
    it("refuses an occurrence whose stored message changed after dispatch", () => {
      assert.equal(
        reason(evidence({ storedOccurrenceMessage: { text: "Edited after dispatch." } })),
        "digest_mismatch",
      );
      assert.equal(reason(evidence({ storedOccurrenceMessage: undefined })), "digest_mismatch");
      assert.equal(
        reason(evidence({ message: { text: "Edited after dispatch.", scheduledTaskId: taskId } })),
        "digest_mismatch",
      );
      // The stamp and the text it covers must agree on the original event itself.
      assert.equal(
        reason(evidence({ originalEvents: [messageEvent(10, { text: "Edited" }), runEvent(11)] })),
        "digest_mismatch",
      );
    });

    it("reads the task back: a deleted, recreated or paused task does not start", () => {
      assert.equal(reason(evidence({ task: null })), "task_missing");
      assert.equal(
        reason(
          evidence({
            task: { enabled: true, verifyStartup: true, createdAt: "2026-12-02T00:00:00.000Z" },
          }),
        ),
        "task_replaced",
      );
      assert.equal(
        reason(
          evidence({ task: { enabled: false, verifyStartup: true, createdAt: taskCreatedAt } }),
        ),
        "task_disabled",
      );
    });
  });

  describe("replay", () => {
    it("ignores a later command reusing the original id with different data", () => {
      const replayed = messageEvent(20, {
        text: "Different data",
        scheduledDelivery: { ...delivery, textSha256: scheduledDeliveryDigest("Different data") },
      });
      assert.equal(
        reason(
          evidence({
            originalEvents: [
              messageEvent(10),
              runEvent(11),
              replayed,
              runEvent(21, RunId.make("replayed")),
            ],
          }),
        ),
        "Verified",
      );
    });

    it("refuses a second run for the same message that the original dispatch did not create", () => {
      assert.equal(
        reason(evidence({ lineageRoot: { id: RunId.make("run:replayed") } })),
        "source_mismatch",
      );
    });
  });

  describe("same-occurrence continuation", () => {
    const continuation = (revision: number, overrides: Partial<ScheduledStartupEvidence> = {}) => {
      const continuationText = scheduledOutputContinuationText(runId, revision);
      return evidence({
        continuation: { revision },
        lineageRoot: { id: RunId.make("run:continuation") },
        lineageRootMessage: { text: continuationText, createdBy: "system" },
        message: { text: continuationText, scheduledTaskId: taskId },
        ...overrides,
      });
    };

    it("admits the scheduler's follow-up for the original run, checked like the original", () => {
      assert.equal(reason(continuation(2)), "Verified");
      assert.equal(reason(continuation(2, { task: null })), "task_missing");
      assert.equal(
        reason(continuation(2, { storedOccurrenceMessage: { text: "Edited" } })),
        "digest_mismatch",
      );
    });

    it("refuses a follow-up a client wrote or one naming another run or revision", () => {
      assert.equal(
        reason(
          continuation(2, {
            lineageRootMessage: {
              text: scheduledOutputContinuationText(runId, 2),
              createdBy: "user",
            },
          }),
        ),
        "source_mismatch",
      );
      const otherRun = scheduledOutputContinuationText(RunId.make("run:other"), 2);
      assert.equal(
        reason(
          continuation(2, {
            lineageRootMessage: { text: otherRun, createdBy: "system" },
            message: { text: otherRun, scheduledTaskId: taskId },
          }),
        ),
        "digest_mismatch",
      );
      assert.equal(
        reason(
          continuation(3, {
            lineageRootMessage: {
              text: scheduledOutputContinuationText(runId, 2),
              createdBy: "system",
            },
          }),
        ),
        "digest_mismatch",
      );
    });

    it("admits a restart, usage-limit or failover continuation of the same run", () => {
      // The server's continue note names no task; the run lineage leads to the original.
      assert.equal(
        reason(evidence({ message: { text: "Continue where you left off." } })),
        "Verified",
      );
      // A failover re-sends the stored text and keeps the task.
      assert.equal(reason(evidence({ message: { text, scheduledTaskId: taskId } })), "Verified");
    });
  });
});
