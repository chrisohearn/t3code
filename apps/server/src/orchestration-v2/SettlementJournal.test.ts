import { CommandId, ThreadId, type OrchestrationV2StoredEvent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";

import { CommandReceiptStoreV2, type CommandReceiptV2 } from "./CommandReceiptStore.ts";
import { EventSinkV2 } from "./EventSink.ts";
import {
  readSettlementJournal,
  reconcileSettlementAttempt,
  decodeSettlementAttemptLookup,
  reconcileEnrolledSettlement,
} from "./SettlementJournal.ts";

const binding = {
  commandId: CommandId.make("managed-settle"),
  threadId: ThreadId.make("owner"),
  commandType: "thread.settle",
} as const;
const accepted: CommandReceiptV2 = {
  ...binding,
  status: "accepted",
  resultSequence: 12,
  acceptedAt: DateTime.makeUnsafe(0),
  error: null,
};
const settled = {
  sequence: 11,
  commandId: binding.commandId,
  event: { type: "thread.settled", threadId: binding.threadId },
} as OrchestrationV2StoredEvent;

const read = (receipt?: CommandReceiptV2, events: OrchestrationV2StoredEvent[] = []) =>
  readSettlementJournal(binding).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(CommandReceiptStoreV2)({
          getByCommandId: () => Effect.succeed(Option.fromNullishOr(receipt)),
        }),
        Layer.mock(EventSinkV2)({ readByCommandId: () => Stream.fromIterable(events) }),
      ),
    ),
  );

describe("settlement journal", () => {
  it.effect("recovers the same committed outcome after a lost callback", () =>
    Effect.gen(function* () {
      const expected = { status: "accepted", resultSequence: 12, settledEventSequence: 11 };
      expect(yield* read(accepted, [settled])).toEqual(expected);
      expect(yield* read(accepted, [settled])).toEqual(expected);
    }),
  );

  it.effect("keeps missing, mismatched and accepted no-op receipts unproven", () =>
    Effect.gen(function* () {
      expect(yield* read()).toEqual({ status: "missing" });
      expect(yield* read({ ...accepted, threadId: ThreadId.make("other") }, [settled])).toEqual({
        status: "mismatched",
      });
      expect(yield* read(accepted)).toEqual({ status: "unproven" });
      expect(yield* read(accepted, [{ ...settled, sequence: 13 }])).toEqual({ status: "unproven" });
    }),
  );

  it.effect("reconciles a lost dispatch reply under the same lock and command identity", () =>
    Effect.gen(function* () {
      let locked = false;
      let receipt: CommandReceiptV2 | undefined;
      let dispatches = 0;
      const enrolled = {
        ...binding,
        environmentId: "local",
        attemptId: "attempt",
        fenceId: "fence",
        expectedNativeRevision: "10",
        expectedRosterRevision: { source: 1, fingerprint: "roster" },
      };
      const attempt = reconcileSettlementAttempt({
        binding: enrolled,
        withDispatchLock: (task) =>
          Effect.acquireUseRelease(
            Effect.sync(() => {
              locked = true;
            }),
            () => task,
            () =>
              Effect.sync(() => {
                locked = false;
              }),
          ),
        validateFence: () => Effect.sync(() => locked),
        dispatch: (input) =>
          Effect.gen(function* () {
            expect(locked).toBe(true);
            expect(input).toEqual(enrolled);
            dispatches += 1;
            receipt = accepted;
            return yield* Effect.fail("reply lost");
          }),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(CommandReceiptStoreV2)({
              getByCommandId: () =>
                Effect.sync(() => {
                  expect(locked).toBe(true);
                  return Option.fromNullishOr(receipt);
                }),
            }),
            Layer.mock(EventSinkV2)({ readByCommandId: () => Stream.make(settled) }),
          ),
        ),
      );
      expect(yield* attempt).toMatchObject({ status: "accepted" });
      expect(yield* attempt).toMatchObject({ status: "accepted" });
      expect(dispatches).toBe(1);
    }),
  );

  it.effect(
    "resolves the fence on the authenticated host and returns the exact journal binding",
    () =>
      Effect.gen(function* () {
        const enrolled = {
          ...binding,
          environmentId: "local",
          attemptId: "attempt",
          fenceId: "fence",
          expectedNativeRevision: "10",
          expectedRosterRevision: { source: 1, fingerprint: "roster" },
        };
        const run = (authenticatedEnvironmentId: string, fenceId: string) =>
          reconcileEnrolledSettlement({
            authenticatedEnvironmentId,
            fenceId,
            lookupBinding: () => Effect.succeed(enrolled),
            reconcile: () => Effect.succeed({ status: "rejected", resultSequence: 12 } as const),
          });
        expect(yield* run("other", "fence")).toEqual({ status: "pending" });
        expect(yield* run("local", "other")).toEqual({ status: "pending" });
        expect(yield* run("local", "fence")).toEqual({
          owner: { environmentId: "local", threadId: binding.threadId },
          attemptId: "attempt",
          commandId: binding.commandId,
          commandType: binding.commandType,
          fenceId: "fence",
          expectedNativeRevision: "10",
          rosterRevision: enrolled.expectedRosterRevision,
          status: "rejected",
          resultSequence: 12,
          receiptRef: "native-command:managed-settle:12",
        });
      }),
  );

  it.effect("decodes the Sidecar lookup envelope without accepting proof fields", () =>
    Effect.gen(function* () {
      const wire = {
        owner: { environmentId: "local", threadId: binding.threadId },
        attemptId: "attempt",
        commandId: binding.commandId,
        commandType: binding.commandType,
        fenceId: "fence",
        expectedNativeRevision: "10",
        expectedRosterRevision: { source: 1, fingerprint: "roster" },
      };
      expect(yield* decodeSettlementAttemptLookup({ binding: wire })).toMatchObject({
        environmentId: "local",
        threadId: binding.threadId,
        commandId: binding.commandId,
      });
      expect(yield* decodeSettlementAttemptLookup({ binding: null })).toBeNull();
      expect(
        yield* Effect.result(
          decodeSettlementAttemptLookup({
            binding: { ...wire, status: "accepted" },
          }),
        ),
      ).toMatchObject({ _tag: "Failure" });
    }),
  );

  it.effect("preserves a definitive native rejection", () =>
    Effect.gen(function* () {
      expect(yield* read({ ...accepted, status: "rejected" })).toEqual({
        status: "rejected",
        resultSequence: 12,
      });
    }),
  );
});
