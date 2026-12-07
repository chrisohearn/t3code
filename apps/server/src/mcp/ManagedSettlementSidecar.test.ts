import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";

import {
  loadManagedSettlementSidecar,
  makeSettlementSidecarCall,
  settlementSidecarUrl,
} from "./ManagedSettlementSidecar.ts";

it.effect(
  "does not register the bridge from incomplete or non-loopback startup configuration",
  () =>
    Effect.gen(function* () {
      const config = (env: Record<string, string>) =>
        loadManagedSettlementSidecar.pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
        );
      const enrolled = {
        T3_MANAGED_SETTLEMENT_ENVIRONMENT_ID: "local",
        T3_MANAGED_SETTLEMENT_SUPERVISOR_SESSION_ID: "supervisor",
        T3_MANAGED_SETTLEMENT_SIDECAR_URL: "http://127.0.0.1:8777/mcp",
        T3_MANAGED_SETTLEMENT_SIDECAR_TOKEN: "fixture-token",
      };
      expect(yield* config({})).toBeNull();
      expect(
        yield* config({ ...enrolled, T3_MANAGED_SETTLEMENT_SIDECAR_URL: "http://127.1/mcp" }),
      ).toBeNull();
      expect(yield* config({ ...enrolled, T3_MANAGED_SETTLEMENT_SIDECAR_TOKEN: "" })).toBeNull();
      expect(yield* config(enrolled)).toMatchObject({
        enrollment: { environmentId: "local", sessionId: "supervisor" },
      });
      expect(settlementSidecarUrl("http://[::1]:8777/mcp")).not.toBeNull();
      expect(settlementSidecarUrl("http://127.0.0.1:8777/mcp?redirect=1")).toBeNull();
    }),
);

it.effect("sends the exact authenticated lookup and validation tools with redirects disabled", () =>
  Effect.gen(function* () {
    const request = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      const rpc = JSON.parse(init?.body as string);
      const data =
        rpc.params.name === "supervisor_settlement_attempt" ? { binding: null } : { valid: false };
      return Promise.resolve(
        Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: data } }),
      );
    });
    const call = makeSettlementSidecarCall(
      new URL("http://127.0.0.1:8777/mcp"),
      Redacted.make("fixture-token"),
      request,
    );
    expect(yield* call("supervisor_settlement_attempt", { fenceId: "fence" })).toEqual({
      binding: null,
    });
    expect(yield* call("supervisor_settlement_fence", { fenceId: "fence" })).toEqual({
      valid: false,
    });
    for (const [, init] of request.mock.calls) {
      expect(init).toMatchObject({
        redirect: "error",
        headers: { authorization: "Bearer fixture-token" },
      });
    }
    expect(request.mock.calls.map(([, init]) => JSON.parse(init?.body as string).params)).toEqual([
      { name: "supervisor_settlement_attempt", arguments: { fenceId: "fence" } },
      { name: "supervisor_settlement_fence", arguments: { fenceId: "fence" } },
    ]);
  }),
);
