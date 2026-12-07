import {
  CommandId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { CommandReceiptStoreV2 } from "./CommandReceiptStore.ts";
import { EventSinkV2 } from "./EventSink.ts";

export const readSettlementJournal = Effect.fn("SettlementJournal.read")(function* (binding: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly commandType: "thread.settle" | "thread.auto-settle";
}) {
  const receipts = yield* CommandReceiptStoreV2;
  const stored = yield* receipts.getByCommandId(binding.commandId);
  if (Option.isNone(stored)) return { status: "missing" } as const;
  const receipt = stored.value;
  if (receipt.threadId !== binding.threadId || receipt.commandType !== binding.commandType) {
    return { status: "mismatched" } as const;
  }
  if (receipt.status === "rejected") {
    return { status: "rejected", resultSequence: receipt.resultSequence } as const;
  }

  const events = yield* EventSinkV2;
  const settled = yield* events.readByCommandId({ commandId: binding.commandId }).pipe(
    Stream.filter(
      (entry) =>
        entry.event.type === "thread.settled" &&
        entry.commandId === binding.commandId &&
        entry.event.threadId === binding.threadId &&
        entry.sequence <= receipt.resultSequence,
    ),
    Stream.runHead,
  );
  // An accepted command receipt can be a no-op. Missing event history cannot prove a commit.
  if (Option.isNone(settled)) return { status: "unproven" } as const;
  return {
    status: "accepted",
    resultSequence: receipt.resultSequence,
    settledEventSequence: settled.value.sequence,
  } as const;
});

const coveredIncompleteOutcome = Schema.Struct({
  itemId: TurnItemId,
  runId: RunId,
  nativeId: Schema.String,
  updatedAt: Schema.String,
  objective: Schema.String,
  incompleteRevision: Schema.String,
  acceptedRevision: Schema.String,
  receiptRef: Schema.String,
  providerObjective: Schema.optionalKey(Schema.Struct({ id: Schema.String, revision: Schema.Int })),
});

export type ManagedSettlementBinding = Parameters<typeof readSettlementJournal>[0] & {
  readonly environmentId: string;
  readonly attemptId: string;
  readonly fenceId: string;
  readonly expectedNativeRevision: string;
  readonly coveredIncompleteOutcomes?: readonly (typeof coveredIncompleteOutcome.Type)[];
  readonly expectedRosterRevision: { readonly source: number; readonly fingerprint: string };
};

const decodeTaskOutcome = Schema.decodeUnknownOption(
  Schema.Struct({
    ws9_task_outcome: Schema.Struct({
      admission_id: Schema.String,
      objective_id: Schema.String,
      objective_revision: Schema.Int,
      state: Schema.String,
    }),
  }),
);

export function hasUncoveredIncompleteOutcome(
  item: OrchestrationV2TurnItem,
  coverage: ManagedSettlementBinding["coveredIncompleteOutcomes"],
): boolean {
  if (item.type !== "dynamic_tool" || item.nativeItemRef?.driver !== "acpRegistry") return false;
  const nativeId = item.nativeItemRef.nativeId;
  if (!nativeId?.startsWith("ws9-task-outcome-")) return false;
  const outcome = Option.getOrUndefined(decodeTaskOutcome(item.output))?.ws9_task_outcome;
  if (outcome?.state !== "incomplete" && item.toolName !== "Task acceptance: incomplete") {
    return false;
  }
  return !coverage?.some(
    (covered) =>
      covered.itemId === item.id &&
      covered.runId === item.runId &&
      covered.nativeId === nativeId &&
      covered.updatedAt === DateTime.formatIso(item.updatedAt) &&
      (outcome === undefined ||
        (nativeId === `ws9-task-outcome-${outcome.admission_id}` &&
          covered.providerObjective?.id === outcome.objective_id &&
          covered.providerObjective.revision === outcome.objective_revision)),
  );
}

export type ManagedSettlementReconciliation =
  | { readonly status: "pending" }
  | { readonly status: "rejected"; readonly resultSequence: number }
  | {
      readonly status: "accepted";
      readonly resultSequence: number;
      readonly settledEventSequence: number;
    };

export const reconcileSettlementAttempt = Effect.fn("SettlementJournal.reconcile")(function* <
  E,
  DispatchError,
  R,
>(driver: {
  readonly binding: ManagedSettlementBinding;
  readonly validateFence: (binding: ManagedSettlementBinding) => Effect.Effect<boolean, E, R>;
  readonly dispatch: (
    binding: ManagedSettlementBinding,
  ) => Effect.Effect<unknown, DispatchError, R>;
  readonly withDispatchLock: <A, Error, Requirements>(
    effect: Effect.Effect<A, Error, Requirements>,
  ) => Effect.Effect<A, Error, Requirements>;
}) {
  const pending = { status: "pending" } as const;
  const terminal = Effect.gen(function* () {
    const initial = yield* readSettlementJournal(driver.binding);
    if (initial.status === "accepted" || initial.status === "rejected") return initial;
    if (initial.status !== "missing" || !(yield* driver.validateFence(driver.binding))) {
      return pending;
    }
    // A transport failure can follow a commit. The journal decides the outcome.
    yield* driver.dispatch(driver.binding).pipe(Effect.result);
    const after = yield* readSettlementJournal(driver.binding);
    return after.status === "accepted" || after.status === "rejected" ? after : pending;
  });
  return yield* driver.withDispatchLock(terminal).pipe(Effect.orElseSucceed(() => pending));
});

const settlementFenceCheck = Schema.Struct({
  owner: Schema.Struct({ environmentId: Schema.String, threadId: ThreadId }),
  attemptId: Schema.String,
  commandId: CommandId,
  commandType: Schema.Literals(["thread.settle", "thread.auto-settle"]),
  fenceId: Schema.String,
  expectedNativeRevision: Schema.String,
  coveredIncompleteOutcomes: Schema.optionalKey(Schema.Array(coveredIncompleteOutcome)),
  expectedRosterRevision: Schema.Struct({ source: Schema.Int, fingerprint: Schema.String }),
});

const decodeLookup = Schema.decodeUnknownEffect(
  Schema.Struct({ binding: Schema.NullOr(settlementFenceCheck) }),
  { onExcessProperty: "error" },
);

export const decodeSettlementAttemptLookup = Effect.fn("SettlementJournal.decodeAttemptLookup")(
  function* (result: unknown) {
    const { binding } = yield* decodeLookup(result);
    if (binding === null) return null;
    const { owner, ...attempt } = binding;
    return { ...attempt, ...owner } satisfies ManagedSettlementBinding;
  },
);

export const reconcileEnrolledSettlement = Effect.fn("SettlementJournal.reconcileEnrolled")(
  function* <E, R>(input: {
    readonly fenceId: string;
    readonly authenticatedEnvironmentId: string;
    readonly lookupBinding: (
      environmentId: string,
      fenceId: string,
    ) => Effect.Effect<ManagedSettlementBinding | null, E, R>;
    readonly reconcile: (
      binding: ManagedSettlementBinding,
    ) => Effect.Effect<ManagedSettlementReconciliation, E, R>;
  }) {
    const pending = { status: "pending" } as const;
    const binding = yield* input
      .lookupBinding(input.authenticatedEnvironmentId, input.fenceId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      binding === null ||
      binding.environmentId !== input.authenticatedEnvironmentId ||
      binding.fenceId !== input.fenceId
    ) {
      return pending;
    }
    const outcome = yield* input.reconcile(binding);
    if (outcome.status === "pending") return pending;
    return {
      ...outcome,
      owner: { environmentId: binding.environmentId, threadId: binding.threadId },
      attemptId: binding.attemptId,
      commandId: binding.commandId,
      commandType: binding.commandType,
      fenceId: binding.fenceId,
      expectedNativeRevision: binding.expectedNativeRevision,
      rosterRevision: binding.expectedRosterRevision,
      receiptRef: `native-command:${binding.commandId}:${outcome.resultSequence}`,
    };
  },
);
