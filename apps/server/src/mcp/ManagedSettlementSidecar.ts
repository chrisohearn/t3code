import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const enrollmentConfig = Config.all({
  environmentId: Config.String("T3_MANAGED_SETTLEMENT_ENVIRONMENT_ID"),
  sessionId: Config.String("T3_MANAGED_SETTLEMENT_SUPERVISOR_SESSION_ID"),
  url: Config.String("T3_MANAGED_SETTLEMENT_SIDECAR_URL"),
  token: Config.Redacted("T3_MANAGED_SETTLEMENT_SIDECAR_TOKEN"),
});

export function settlementSidecarUrl(value: string): URL | null {
  // Check the original authority too: URL normalizes noncanonical IPv4 literals.
  if (!/^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?\/mcp$/u.test(value)) return null;
  return URL.parse(value);
}

const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      jsonrpc: Schema.Literal("2.0"),
      id: Schema.Literal(1),
      result: Schema.Struct({
        isError: Schema.optional(Schema.Literal(false)),
        structuredContent: Schema.Unknown,
      }),
    }),
  ),
);

type SidecarSettlementTool = "supervisor_settlement_attempt" | "supervisor_settlement_fence";

export const makeSettlementSidecarCall = (
  url: URL,
  token: Redacted.Redacted<string>,
  request: typeof fetch = fetch,
) =>
  Effect.fn("ManagedSettlementSidecar.call")(function* (
    method: SidecarSettlementTool,
    args: Readonly<Record<string, unknown>>,
  ) {
    const body = yield* encodeRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: method, arguments: args },
    });
    const response = yield* Effect.tryPromise({
      try: async (signal) => {
        const reply = await request(url, {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            authorization: `Bearer ${Redacted.value(token)}`,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-protocol-version": "2025-06-18",
          },
          body,
        });
        if (!reply.ok) return null;
        const reader = reply.body?.getReader();
        if (reader === undefined) return null;
        const decoder = new TextDecoder();
        let responseBody = "";
        let size = 0;
        try {
          for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            size += chunk.value.byteLength;
            if (size > 16_384) return null;
            responseBody += decoder.decode(chunk.value, { stream: true });
          }
          responseBody += decoder.decode();
        } finally {
          await reader.cancel();
          reader.releaseLock();
        }
        const json = reply.headers.get("content-type")?.includes("text/event-stream")
          ? responseBody
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim())
              .join("")
          : responseBody;
        return json;
      },
      catch: () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Sidecar settlement endpoint unavailable.",
        }),
    }).pipe(Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.succeed(null) }));
    const decoded = yield* decodeResponse(response);
    return decoded.result.structuredContent;
  });

export const loadManagedSettlementSidecar = enrollmentConfig.pipe(
  Effect.map(({ environmentId, sessionId, url, token }) => {
    const endpoint = settlementSidecarUrl(url);
    const secret = Redacted.value(token);
    if (endpoint === null || !environmentId.trim() || !sessionId.trim() || !secret.trim())
      return null;
    return {
      enrollment: { environmentId, sessionId },
      sidecarCall: makeSettlementSidecarCall(endpoint, token),
    };
  }),
  Effect.orElseSucceed(() => null),
);
