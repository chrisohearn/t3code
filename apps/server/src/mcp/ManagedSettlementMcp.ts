import { CommandId, NonNegativeInt, OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { OrchestratorV2Shape } from "../orchestration-v2/Orchestrator.ts";
import {
  decodeSettlementAttemptLookup,
  reconcileEnrolledSettlement,
  type ManagedSettlementBinding,
} from "../orchestration-v2/SettlementJournal.ts";
import { McpInvocationContext, type McpInvocationScope } from "./McpInvocationContext.ts";
import * as Access from "./McpToolAccess.ts";

const MANAGED_SETTLEMENT_TOOL = "t3_managed_settlement_reconcile";

export const ManagedSettlementInput = Schema.Struct({
  fenceId: Schema.String.check(Schema.isUUID()),
});
const decodeInput = Schema.decodeUnknownEffect(ManagedSettlementInput, {
  onExcessProperty: "error",
});
const decodeValidation = Schema.decodeUnknownEffect(Schema.Struct({ valid: Schema.Boolean }), {
  onExcessProperty: "error",
});

export interface ManagedSettlementEnrollment {
  readonly environmentId: string;
  readonly sessionId: string;
}

export const mayReconcileManagedSettlement = (
  enrollment: ManagedSettlementEnrollment | undefined,
  scope: Pick<McpInvocationScope, "environmentId" | "client" | "thread">,
  directLoopback: boolean,
): boolean =>
  enrollment !== undefined &&
  directLoopback &&
  scope.environmentId === enrollment.environmentId &&
  scope.thread === undefined &&
  scope.client?.linked !== true &&
  scope.client?.access === "full-access" &&
  scope.client.sessionId === enrollment.sessionId;

export const makeManagedSettlementHandler = <E, R>(dependencies: {
  readonly enrollment?: ManagedSettlementEnrollment;
  readonly sidecarCall: (
    method: "supervisor_settlement_attempt" | "supervisor_settlement_fence",
    args: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<unknown, E, R>;
  readonly reconcile: OrchestratorV2Shape["reconcileManagedSettlement"];
}) =>
  Effect.fn("ManagedSettlementMcp.reconcile")(function* (input: {
    readonly arguments: unknown;
    readonly scope: McpInvocationScope;
    readonly directLoopback: boolean;
  }) {
    if (
      !mayReconcileManagedSettlement(dependencies.enrollment, input.scope, input.directLoopback)
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "The managed settlement bridge is unavailable to this principal.",
      });
    }
    const decoded = yield* decodeInput(input.arguments).pipe(
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Expected only a settlement fence ID.",
          }),
      ),
    );
    const validateFence = ({ environmentId, threadId, ...binding }: ManagedSettlementBinding) =>
      dependencies
        .sidecarCall("supervisor_settlement_fence", {
          ...binding,
          owner: { environmentId, threadId },
        })
        .pipe(
          Effect.flatMap(decodeValidation),
          Effect.map(({ valid }) => valid),
        );
    return yield* reconcileEnrolledSettlement({
      fenceId: decoded.fenceId,
      authenticatedEnvironmentId: input.scope.environmentId,
      lookupBinding: (_environmentId, fenceId) =>
        dependencies
          .sidecarCall("supervisor_settlement_attempt", { fenceId })
          .pipe(Effect.flatMap(decodeSettlementAttemptLookup)),
      reconcile: (binding) => dependencies.reconcile(binding, validateFence),
    }).pipe(Effect.orElseSucceed(() => ({ status: "pending" }) as const));
  });

const journalFields = {
  owner: Schema.Struct({ environmentId: Schema.String, threadId: ThreadId }),
  attemptId: Schema.String,
  commandId: CommandId,
  commandType: Schema.Literals(["thread.settle", "thread.auto-settle"]),
  fenceId: Schema.String,
  expectedNativeRevision: Schema.String,
  rosterRevision: Schema.Struct({ source: Schema.Int, fingerprint: Schema.String }),
  receiptRef: Schema.String,
  resultSequence: NonNegativeInt,
};

export const makeManagedSettlementToolkit = <E>(
  dependencies: Parameters<typeof makeManagedSettlementHandler<E, never>>[0],
) => {
  const exposed = () => {
    const fiber = Fiber.getCurrent();
    const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
    return (
      scope !== undefined &&
      mayReconcileManagedSettlement(dependencies.enrollment, scope, scope.directLoopback === true)
    );
  };
  const toolkit = Toolkit.make(
    Tool.make(MANAGED_SETTLEMENT_TOOL, {
      description: "Reconcile one enrolled settlement fence on this host.",
      parameters: ManagedSettlementInput,
      success: Schema.Union([
        Schema.Struct({ status: Schema.Literal("pending") }),
        Schema.Struct({ ...journalFields, status: Schema.Literal("rejected") }),
        Schema.Struct({
          ...journalFields,
          status: Schema.Literal("accepted"),
          settledEventSequence: NonNegativeInt,
        }),
      ]),
      failure: OrchestratorMcpFailure,
      failureMode: "return",
      dependencies: [McpInvocationContext, ThreadManagementService],
    }).annotate(McpSchema.EnabledWhen, exposed),
  );
  const handle = makeManagedSettlementHandler(dependencies);
  return {
    toolkit,
    handlers: Access.toLayer(toolkit, {
      t3_managed_settlement_reconcile: Access.writes((args) =>
        McpInvocationContext.pipe(
          Effect.flatMap((scope) =>
            handle({ arguments: args, scope, directLoopback: scope.directLoopback === true }),
          ),
        ),
      ),
    }),
  };
};
