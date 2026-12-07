import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import { it } from "@effect/vitest";

import type { McpInvocationScope } from "./McpInvocationContext.ts";
import {
  makeManagedSettlementHandler,
  mayReconcileManagedSettlement,
} from "./ManagedSettlementMcp.ts";

const fenceId = "f6dda5c5-3677-47f0-a796-63142e05b763";
const environmentId = EnvironmentId.make("local");
const enrollment = { environmentId, sessionId: "supervisor" };
const scope: McpInvocationScope = {
  environmentId,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "test",
  thread: undefined,
  client: { label: "Supervisor", sessionId: enrollment.sessionId, access: "full-access" },
};

it.effect("hides and denies the settlement bridge outside the enrolled direct host principal", () =>
  Effect.gen(function* () {
    let calls = 0;
    const handle = makeManagedSettlementHandler({
      enrollment,
      sidecarCall: () =>
        Effect.sync(() => {
          calls += 1;
          return { binding: null };
        }),
      reconcile: () => Effect.succeed({ status: "pending" } as const),
    });
    const denied: readonly (readonly [McpInvocationScope, boolean])[] = [
      [{ ...scope, environmentId: EnvironmentId.make("different") }, true],
      [{ ...scope, client: { ...scope.client!, sessionId: "ordinary" } }, true],
      [{ ...scope, client: { ...scope.client!, access: "read-only" } }, true],
      [{ ...scope, client: { ...scope.client!, linked: true } }, true],
      [scope, false],
    ];
    for (const [caller, directLoopback] of denied) {
      expect(mayReconcileManagedSettlement(enrollment, caller, directLoopback)).toBe(false);
      const outcome = yield* Effect.result(
        handle({ arguments: { fenceId }, scope: caller, directLoopback }),
      );
      expect(outcome).toMatchObject({ _tag: "Failure", failure: { code: "capability_denied" } });
    }
    expect(calls).toBe(0);
    expect(mayReconcileManagedSettlement(enrollment, scope, true)).toBe(true);
    expect(yield* handle({ arguments: { fenceId }, scope, directLoopback: true })).toEqual({
      status: "pending",
    });
    const bad = yield* Effect.result(
      handle({ arguments: { fenceId, commandId: "forged" }, scope, directLoopback: true }),
    );
    expect(bad).toMatchObject({ _tag: "Failure", failure: { code: "invalid_request" } });
    expect(calls).toBe(1);
  }),
);
