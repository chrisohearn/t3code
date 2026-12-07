import type { OrchestrationV2ServerCommand } from "@t3tools/contracts";
import { ThreadToolkit } from "./thread/tools.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import { pinOrderKeyBetween } from "@t3tools/shared/pinOrderKey";
import { RuntimeModeChangeActor } from "../../orchestration-v2/DispatchModeLimit.ts";
import { CommandActor } from "../../orchestration-v2/CommandActor.ts";
import * as McpEvents from "../McpEvents.ts";
import * as AgentRegistry from "../../persistence/AgentRegistry.ts";
import * as McpRequestLog from "../../persistence/McpRequestLog.ts";
import * as BridgeStatusService from "../BridgeStatusService.ts";
import { BridgeToolkit } from "./bridge/tools.ts";
import * as BridgeHandlers from "./bridge/handlers.ts";
import * as McpBridgeMetrics from "../McpBridgeMetrics.ts";
import * as McpClientThreads from "../../persistence/McpClientThreads.ts";
import * as WorkLedger from "../../persistence/WorkLedger.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ChatImageAttachment,
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  OrchestrationV2McpApprovalAnswer,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskError,
  ScheduledTask,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as HandoffTestkit from "../../peer/handoff/ThreadHandoff.testkit.ts";
import * as Schema from "effect/Schema";
import { McpAttachmentInput } from "./attachment/input.ts";
import { McpSchema, McpServer } from "effect/ai";
import { FetchHttpClient } from "effect/http";

import {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorProviderSelectionBusyError,
} from "../../orchestration-v2/Orchestrator.ts";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ScratchThreadPromotion from "../../project/ScratchThreadPromotion.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import { dispatchFailure } from "../threadAccess.ts";
import { ApprovalReviewEscalation, McpApprovalAnswerContext } from "../McpApprovalAnswerContext.ts";
import * as EnvironmentHandlers from "./environment/handlers.ts";
import * as AttachmentHandlers from "./attachment/handlers.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";

const layerClientThreads = Layer.mock(McpClientThreads.McpClientThreads)({
  record: () => Effect.void,
  list: () => Effect.succeed([]),
});
const layerOrchestratorToolkit = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provide(layerClientThreads),
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";

const decodeThreadSearchResult = Schema.decodeEffect(
  ThreadToolkit.tools.t3_thread_search.successSchema,
);
const decodeMcpAttachmentInput = Schema.decodeUnknownEffect(McpAttachmentInput);
const encodeApprovalAnswer = Schema.encodeSync(
  Schema.fromJsonString(OrchestrationV2McpApprovalAnswer),
);
const encodeEscalation = Schema.encodeEffect(Schema.fromJsonString(ApprovalReviewEscalation));
const decodeThreadReadResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);

const layerThreadToolkitWithProviders = (
  providerRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([]),
  }),
) =>
  McpHttpServer.layerThreadToolkit.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
    Layer.provide(Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({})),

    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(NodeServices.layer),
    // Tool analytics read the registry whenever one is present.
    Layer.provide(providerRegistry),
  );

const layerThreadToolkit = layerThreadToolkitWithProviders();

const threadId = ThreadId.make("mcp-core-thread");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("mcp-core-environment"),
  requestNamespace: "mcp-core-session",
  thread: {
    threadId,
    providerSessionId: "mcp-core-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-core", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-core", version: "1" },
  },
  getClient: Effect.die("unused"),
});

it.effect(
  "ledger permits outside and thread callers to read but requires operate access to write",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const metrics = yield* McpBridgeMetrics.McpBridgeMetrics;
      const log = yield* McpRequestLog.McpRequestLog;
      const call = (
        name: string,
        args: object,
        invocation: McpInvocationContext.McpInvocationScope,
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
      const outside = {
        ...scope,
        thread: undefined,
        client: { sessionId: "ledger-session", label: "Jarvis", access: "read-only" as const },
      };
      const item = { key: "ledger-task", title: "Task", ownerKind: "jarvis", ownerName: "chief" };
      expect(declaredFailure(yield* call("ledger_upsert", item, outside))).toMatchObject({
        code: "capability_denied",
      });
      expect(
        (yield* call("ledger_upsert", item, {
          ...outside,
          client: { ...outside.client, access: "full-access" },
        })).isError,
      ).toBe(false);
      expect((yield* call("ledger_query", {}, outside)).structuredContent).toMatchObject({
        items: [{ ...item, updatedBy: "ledger-session" }],
      });
      expect(
        (yield* call("ledger_upsert", { key: item.key, status: "done" }, scope)).structuredContent,
      ).toMatchObject({ status: "done", updatedBy: threadId });
      expect(
        declaredFailure(yield* call("ledger_query", {}, { ...outside, capabilities: new Set() })),
      ).toMatchObject({ code: "capability_denied" });
      expect(yield* metrics.read("ledger-session")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            tool: "ledger_upsert",
            calls: 2,
            errors: 1,
            responseBytes: expect.any(Number),
          }),
        ]),
      );
      expect(yield* metrics.read("another-session")).toEqual([]);
      const usage = yield* call("mcp_usage", {}, outside);
      expect(usage.structuredContent).toMatchObject({
        byClient: [{ client: "ledger-session", calls: 4, errors: 2 }],
      });
      expect((yield* log.usage({}, undefined)).byClient).toEqual(
        expect.arrayContaining([expect.objectContaining({ client: threadId, calls: 1 })]),
      );
      expect(
        (yield* call(
          "mcp_usage",
          {},
          { ...outside, client: { ...outside.client, sessionId: "unrelated" } },
        )).structuredContent,
      ).toMatchObject({ byClient: [], byTool: [] });
    }).pipe(
      Effect.provide(
        Layer.merge(
          McpHttpServer.layerLedgerToolkit,
          McpHttpServer.toolkitRegistration(BridgeToolkit, BridgeHandlers.layer),
        ).pipe(
          Layer.provide(Layer.mock(BridgeStatusService.BridgeStatusService)({})),
          Layer.provide(Layer.mock(McpEvents.McpEvents)({})),
          Layer.provide(Layer.mock(AgentRegistry.AgentRegistry)({})),
          Layer.provideMerge(McpRequestLog.layer.pipe(Layer.provide(Sqlite.layerMemory))),
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provideMerge(McpBridgeMetrics.layer),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(WorkLedger.layer.pipe(Layer.provide(Sqlite.layerMemory))),
        ),
      ),
    ),
);

it.effect("checks capability through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.some(({ tool }) => tool.name === "t3_thread_organize")).toBe(true);
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          capabilities: new Set<never>(),
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toMatchObject({ code: "capability_denied" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
      ),
    ),
  ),
);

it.effect("only outside full-access sign-ins answer approvals, with attribution", () => {
  const shell = McpToolAccessTestkit.liveThreadShell(ThreadId.make("someone-elses-thread"));
  const requestId = RuntimeRequestId.make("outside-approval");
  const projection = McpToolAccessTestkit.idleThreadProjection(shell);
  const decisionContext: Array<unknown> = [];
  const outside = (
    access: "read-only" | "approval-required" | "auto-accept-edits" | "auto" | "full-access",
  ): McpInvocationContext.McpInvocationScope => ({
    ...scope,
    thread: undefined,
    client: { sessionId: "outside-session", label: "Outside client", access, linked: false },
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const respond = (invocation: McpInvocationContext.McpInvocationScope, decision: string) =>
      server
        .callTool({
          name: "t3_pending_request",
          arguments: {
            action: "respond",
            threadId: shell.id,
            requestId,
            decision,
            note: "Chris said yes.",
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    for (const invocation of [
      scope,
      outside("read-only"),
      outside("approval-required"),
      outside("auto-accept-edits"),
      outside("auto"),
      {
        ...outside("full-access"),
        client: {
          ...outside("full-access").client!,
          narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" } as const,
        },
      },
      {
        ...outside("full-access"),
        client: {
          ...outside("full-access").client!,
          narrowedTo: { runtimeMode: "approval-required", interactionMode: "default" } as const,
        },
      },
    ]) {
      expect((yield* respond(invocation, "accept")).isError).toBe(true);
    }
    expect(decisionContext).toHaveLength(0);
    for (const decision of ["acceptForSession", "acceptAlways", "cancel"]) {
      const result = yield* respond(outside("full-access"), decision).pipe(Effect.result);
      expect(result._tag === "Failure" || result.success.isError).toBe(true);
    }
    expect(decisionContext).toHaveLength(0);
    for (const decision of ["accept", "decline"]) {
      expect((yield* respond(outside("full-access"), decision)).isError).not.toBe(true);
    }
    expect(decisionContext).toEqual([
      {
        sessionId: "outside-session",
        clientLabel: "Outside client",
        originEnvironmentId: scope.environmentId,
        note: "Chris said yes.",
      },
      {
        sessionId: "outside-session",
        clientLabel: "Outside client",
        originEnvironmentId: scope.environmentId,
        note: "Chris said yes.",
      },
    ]);
    const log = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({ name: "t3_approval_log", arguments: {} })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    expect(declaredFailure(yield* log(outside("auto")))).toMatchObject({
      code: "capability_denied",
    });
    expect((yield* log(outside("full-access"))).structuredContent).toMatchObject({
      records: [],
      nextCursor: null,
    });
    const forwarded = {
      ...outside("full-access"),
      client: {
        ...outside("full-access").client!,
        linked: true,
        approvalOrigin: {
          environmentId: EnvironmentId.make("origin-env"),
          sessionId: "jarvis-origin-session",
          clientLabel: "Jarvis",
        },
      },
    };
    for (const decision of ["accept", "decline"]) {
      expect(declaredFailure(yield* respond(forwarded, decision))).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining("direct sign-in to the target server"),
      });
    }
    expect(
      declaredFailure(
        yield* respond(
          {
            ...outside("full-access"),
            client: { ...outside("auto").client!, linked: true },
          },
          "accept",
        ),
      ),
    ).toMatchObject({
      code: "capability_denied",
      message: expect.stringContaining("direct sign-in to the target server"),
    });
    expect(decisionContext).toHaveLength(2);
    const refused = (yield* log(outside("full-access"))).structuredContent as {
      records: ReadonlyArray<unknown>;
    };
    expect(refused.records.slice(0, 2)).toEqual(
      ["accept", "decline"].map((decision) =>
        expect.objectContaining({
          sessionId: "jarvis-origin-session",
          clientLabel: "Jarvis",
          originEnvironmentId: "origin-env",
          forwardedBy: { sessionId: "outside-session", clientLabel: "Outside client" },
          threadId: shell.id,
          requestId,
          requested: { requestKind: "command", prompt: "Run tests" },
          decision: "refused",
          attemptedDecision: decision,
          answeredAt: expect.any(String),
          note: "Chris said yes.",
        }),
      ),
    );
    expect(refused.records[2]).toMatchObject({
      sessionId: "outside-session",
      clientLabel: "Outside client",
      decision: "refused",
      forwardedBy: { sessionId: "outside-session", clientLabel: "Outside client" },
    });
    expect(refused.records[2]).not.toHaveProperty("originEnvironmentId");
    const sql = yield* SqlClient.SqlClient;
    const record = {
      sessionId: "outside-session",
      clientLabel: "Outside client",
      threadId: shell.id,
      requestId,
      requested: { requestKind: "command" as const, prompt: "Run tests" },
      decision: "accept" as const,
      answeredAt: "2026-11-12T00:00:00.000Z",
      note: "Chris said yes.",
    };
    const reviewer = {
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "reviewer" },
      reason: "Requested work",
    };
    yield* sql`INSERT INTO mcp_approval_answers (thread_id, request_id, answer_json)
      VALUES (${shell.id}, ${requestId}, ${encodeApprovalAnswer({ ...record, reviewer })})`;
    const escalation = {
      threadId: shell.id,
      requestId,
      answeredAt: record.answeredAt,
      decision: "escalate" as const,
      reviewer: { ...reviewer, reason: "Possible spending" },
    };
    const escalationJson = yield* encodeEscalation(escalation);
    yield* sql`INSERT INTO mcp_approval_answers (thread_id, request_id, outcome, answer_json)
      VALUES (${shell.id}, ${requestId}, 'refused', ${escalationJson})`;
    expect((yield* log(outside("full-access"))).structuredContent).toEqual({
      records: [...refused.records, { ...record, reviewer }, escalation],
      nextCursor: null,
    });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(id === threadId ? McpToolAccessTestkit.liveThreadShell(id) : shell),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...projection,
                runtimeRequests: [
                  {
                    id: requestId,
                    nodeId: NodeId.make("approval-node"),
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind: "command",
                    status: "pending",
                    responseCapability: { type: "message" },
                    createdAt: shell.createdAt,
                    resolvedAt: null,
                  },
                ],
                turnItems: [
                  {
                    id: TurnItemId.make("approval-item"),
                    threadId: shell.id,
                    runId: null,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 0,
                    status: "running",
                    title: null,
                    startedAt: shell.createdAt,
                    completedAt: null,
                    updatedAt: shell.updatedAt,
                    type: "approval_request",
                    requestId,
                    requestKind: "command",
                    prompt: "Run tests",
                  },
                ],
              }),
            dispatch: () =>
              Effect.gen(function* () {
                decisionContext.push(
                  Option.getOrUndefined(yield* Effect.serviceOption(McpApprovalAnswerContext)),
                );
                return { sequence: 1, storedEvents: [] };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("an answered question reports already answered instead of not found", () => {
  const shell = McpToolAccessTestkit.liveThreadShell(threadId);
  const requestId = RuntimeRequestId.make("answered-question");
  const projection = McpToolAccessTestkit.idleThreadProjection(shell);
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const respond = (id: string) =>
      server
        .callTool({
          name: "t3_pending_request",
          arguments: { action: "respond", requestId: id, answers: { size: "large" } },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const listed = yield* server
      .callTool({ name: "t3_pending_request", arguments: { action: "list" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(listed.structuredContent).toMatchObject({
      requests: [
        { requestId: "pending-approval", kind: "approval" },
        { requestId: "pending-question", kind: "user_input" },
      ],
    });
    expect(declaredFailure(yield* respond("pending-approval"))).toMatchObject({
      code: "invalid_request",
    });
    expect(declaredFailure(yield* respond(requestId))).toMatchObject({
      code: "invalid_request",
      message: "The user-input request was already answered.",
    });
    expect(declaredFailure(yield* respond("missing-question"))).toMatchObject({
      code: "invalid_request",
      message: "The pending user-input request was not found.",
    });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(shell),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...projection,
                runtimeRequests: [
                  {
                    id: requestId,
                    nodeId: NodeId.make("root"),
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind: "user_input",
                    status: "resolved",
                    responseCapability: { type: "message" },
                    createdAt: shell.createdAt,
                    resolvedAt: shell.updatedAt,
                    answers: { size: "large" },
                  },
                  ...(["command", "user_input"] as const).map((kind) => ({
                    id: RuntimeRequestId.make(
                      kind === "command" ? "pending-approval" : "pending-question",
                    ),
                    nodeId: NodeId.make("root"),
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind,
                    status: "pending" as const,
                    responseCapability: { type: "message" as const },
                    createdAt: shell.createdAt,
                    resolvedAt: null,
                  })),
                ],
                turnItems: [
                  {
                    id: TurnItemId.make("answered-question-item"),
                    threadId,
                    runId: null,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 0,
                    status: "completed",
                    title: null,
                    startedAt: shell.createdAt,
                    completedAt: shell.updatedAt,
                    updatedAt: shell.updatedAt,
                    type: "user_input_request",
                    requestId,
                    questions: [],
                  },
                ],
              }),
            dispatch: () => Effect.die("an answered question must not dispatch again"),
          }),
        ),
      ),
    ),
  );
});

it.effect(
  "stamps an MCP question answer as an agent's or outside client's, never the owner's",
  () => {
    const shell = McpToolAccessTestkit.liveThreadShell(threadId);
    const requestId = RuntimeRequestId.make("pending-question");
    const projection = McpToolAccessTestkit.idleThreadProjection(shell);
    const answeredBy: Array<unknown> = [];
    const outside: McpInvocationContext.McpInvocationScope = {
      ...scope,
      thread: undefined,
      client: {
        sessionId: "outside",
        label: "Outside client",
        access: "full-access",
        linked: false,
      },
    };
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      for (const invocation of [scope, outside]) {
        const result = yield* server
          .callTool({
            name: "t3_pending_request",
            arguments: { action: "respond", threadId, requestId, answers: { size: "large" } },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        expect(result.isError).not.toBe(true);
      }
      expect(answeredBy).toEqual(["agent", "mcp_client"]);
    }).pipe(
      Effect.provide(
        layerThreadToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(shell),
              getProjectThreadRecords: () =>
                Effect.succeed({
                  ...projection,
                  runtimeRequests: [
                    {
                      id: requestId,
                      nodeId: NodeId.make("root"),
                      providerTurnId: null,
                      nativeRequestRef: null,
                      kind: "user_input",
                      status: "pending",
                      responseCapability: { type: "message" },
                      createdAt: shell.createdAt,
                      resolvedAt: null,
                    },
                  ],
                  turnItems: [
                    {
                      id: TurnItemId.make("pending-question-item"),
                      threadId,
                      runId: null,
                      nodeId: null,
                      providerThreadId: null,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: 0,
                      status: "running",
                      title: null,
                      startedAt: shell.createdAt,
                      completedAt: null,
                      updatedAt: shell.updatedAt,
                      type: "user_input_request",
                      requestId,
                      questions: [],
                    },
                  ],
                }),
              dispatch: () =>
                Effect.gen(function* () {
                  answeredBy.push(
                    Option.getOrUndefined(
                      Option.map(yield* Effect.serviceOption(CommandActor), (actor) => actor.kind),
                    ),
                  );
                  return { sequence: 1, storedEvents: [] };
                }),
            }),
          ),
        ),
      ),
    );
  },
);
it.effect("a pending question read keeps option previews", () => {
  const shell = McpToolAccessTestkit.liveThreadShell(threadId);
  const requestId = RuntimeRequestId.make("previewed-question");
  const projection = McpToolAccessTestkit.idleThreadProjection(shell);
  const questions = [
    {
      id: "post",
      header: "Review",
      question: "Post it?",
      options: [{ label: "Post", description: "Publish the draft", preview: "Full proposed text" }],
    },
  ];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_pending_request", arguments: { action: "read", requestId } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.structuredContent).toEqual({ requestId, questions });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(shell),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...projection,
                runtimeRequests: [
                  {
                    id: requestId,
                    nodeId: NodeId.make("root"),
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind: "user_input",
                    status: "pending",
                    responseCapability: { type: "message" },
                    createdAt: shell.createdAt,
                    resolvedAt: null,
                  },
                ],
                turnItems: [
                  {
                    id: TurnItemId.make("previewed-question-item"),
                    threadId,
                    runId: null,
                    nodeId: null,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 0,
                    status: "running",
                    title: null,
                    startedAt: shell.createdAt,
                    completedAt: null,
                    updatedAt: shell.updatedAt,
                    type: "user_input_request",
                    requestId,
                    questions,
                  },
                ],
              }),
          }),
        ),
      ),
    ),
  );
});

it("bounds public command rejections and redacts internal dispatch causes", () => {
  const command = { commandId: CommandId.make("mcp-core-command"), commandType: "thread.settle" };
  expect(
    dispatchFailure(new OrchestratorDispatchError({ ...command, cause: "🙂".repeat(1001) }))
      .message,
  ).toBe("🙂".repeat(1000));
  expect(
    dispatchFailure(
      new OrchestratorCommandRejectedError({ ...command, cause: "Run is not queued." }),
    ).message,
  ).toBe("Run is not queued.");
  const busy = new OrchestratorProviderSelectionBusyError({
    commandId: command.commandId,
    threadId,
  });
  expect(dispatchFailure(busy)).toMatchObject({ code: "invalid_request", message: busy.message });
  for (const cause of [
    undefined,
    "",
    new Error("private-storage-path"),
    { message: "private-storage-path" },
  ]) {
    expect(dispatchFailure(new OrchestratorDispatchError({ ...command, cause }))).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
    expect(
      dispatchFailure(new OrchestratorCommandRejectedError({ ...command, cause })),
    ).toMatchObject({
      code: "orchestration_error",
      message: "The operation could not be completed.",
    });
  }
  expect(
    dispatchFailure(new OrchestratorProjectionError({ threadId, cause: "private-storage-path" })),
  ).toMatchObject({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });
});

const fullAccessThreadId = ThreadId.make("mcp-core-full-access-thread");

it.effect("returns an HTML render reference that Codex and Claude tool rows both carry", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "html_render",
        arguments: { html: "<p>Revenue</p>", title: "Revenue", height: 240 },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    const reference = htmlRenderFromToolItem({
      toolName: "t3-code.html_render",
      output: result.structuredContent,
    });
    expect(reference).toMatchObject({ title: "Revenue", height: 240 });
    expect(
      htmlRenderFromToolItem({ toolName: "mcp__t3-code__html_render", output: result.content }),
    ).toEqual(reference);
    // Only a full-access thread may have the server read a file for it.
    const byPath = (name: string, caller: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name,
          arguments: {
            path: "/t3-missing-dir/revenue.html",
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          // html_preview reports failures as plain text, html_render as a declared failure.
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const fullAccess = { ...scope, thread: { ...scope.thread!, threadId: fullAccessThreadId } };
    for (const name of ["html_preview", "html_render"]) {
      expect(yield* byPath(name, scope), name).toContain("only full-access threads");
      expect(yield* byPath(name, fullAccess), name).toContain("not a readable HTML document");
    }
    // Inlining a local image is a read the server does for the caller as well, however the
    // reference is spelled.
    const withLocalImage = (
      name: string,
      caller: McpInvocationContext.McpInvocationScope,
      html: string,
    ) =>
      server
        .callTool({
          name,
          arguments: {
            html,
            ...(name === "html_render" ? { title: "Revenue", height: 240 } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.map((result) => (result.isError ? JSON.stringify(result.content) : undefined)),
        );
    const localImagePages = [
      '<img src="/t3-missing-dir/private.png">',
      '<p title="<head>">"/t3-missing-dir/private.png"</p>',
    ];
    for (const name of ["html_preview", "html_render"]) {
      for (const html of localImagePages) {
        expect(yield* withLocalImage(name, scope, html), `${name}: ${html}`).toContain(
          "Only full-access threads may pass a local image path",
        );
      }
    }
    expect(yield* withLocalImage("html_render", fullAccess, localImagePages[0]!)).toContain(
      "could not be read: /t3-missing-dir/private.png",
    );
  }).pipe(
    Effect.provide(
      McpHttpServer.layerHtmlToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpProviderSessions.layer),
        Layer.provide(ThreadViewers.layer),
        Layer.provide(PreviewBrowser.layer),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-html-render-" })),
        Layer.provide(
          DocumentText.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed({
                id,
                deletedAt: null,
                archivedAt: null,
                activeRunId: RunId.make("mcp-core-run"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                runtimeMode: id === fullAccessThreadId ? "full-access" : "approval-required",
                interactionMode: "default",
              } as OrchestrationV2ThreadShell),
          }),
        ),
      ),
    ),
  ),
);

it.effect("captures send_to_user results for providers that drop MCP outputs", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
    const draft = "### Status\n\nAll checks passed.";
    const result = yield* server
      .callTool({ name: "send_to_user", arguments: { message: draft } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).not.toBe(true);
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toEqual(
      { sentMessage: draft },
    );
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: draft })).toBe(
      undefined,
    );

    const invalid = yield* server
      .callTool({ name: "send_to_user", arguments: { message: "" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.flip,
      );
    expect(invalid).toMatchObject({ _tag: "InvalidParams" });
    expect(yield* mcpSessions.takeToolResult(threadId, "send_to_user", { message: "" })).toEqual({
      isError: true,
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerMessageToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(McpProviderSessions.layer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
      ),
    ),
  ),
);

it.effect("records only failed calls of tools that hand off no work", () => {
  // Recording runs detached from the tool response, so the first event is awaited.
  const recorded = Deferred.makeUnsafe<{ event: string; properties: object }>();
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const organize = (capabilities: McpInvocationContext.McpInvocationScope["capabilities"]) =>
      server.callTool({ name: "t3_thread_organize", arguments: { action: "pin" } }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          capabilities,
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect((yield* organize(scope.capabilities)).isError).not.toBe(true);
    expect(declaredFailure(yield* organize(new Set<never>()))).toMatchObject({
      code: "capability_denied",
    });
    // The successful call ran first, so it would be the first event if it were recorded.
    expect(yield* Deferred.await(recorded)).toMatchObject({
      event: "mcp.tool.invoked",
      properties: { tool: "t3_thread_organize", outcome: "error" },
    });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: ({ threadId: id }) =>
              Effect.succeed(
                McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(id)),
              ),
            listActiveShellIndex: () => Effect.succeed([]),
            dispatch: () => Effect.succeed({ sequence: 1 } as never),
          }),
        ),
        Layer.provide(
          Layer.succeed(
            AnalyticsService.AnalyticsService,
            AnalyticsService.AnalyticsService.of({
              record: (event, properties) =>
                Deferred.succeed(recorded, { event, properties: properties ?? {} }),
              flush: Effect.void,
              recordOwners: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
  );
});

it.effect("requires a projectId to file a scratch thread and returns the moved set", () => {
  const filed: unknown[] = [];
  const moved = [threadId, ThreadId.make("folder-mate")];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (args: Record<string, unknown>) =>
      server
        .callTool({ name: "t3_thread_organize", arguments: { action: "move", ...args } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    expect(declaredFailure(yield* call({}))).toMatchObject({
      code: "invalid_request",
      message: "This action needs `projectId`.",
    });
    expect(filed).toEqual([]);
    const result = yield* call({ projectId: "registered-project" });
    expect(result.structuredContent).toEqual({ moved: true, threadIds: moved });
    expect(filed).toEqual([{ threadId, projectId: ProjectId.make("registered-project") }]);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerThreadToolkit.pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Sqlite.layerMemory),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        ),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: ({ threadId: id }) =>
              Effect.succeed(
                McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(id)),
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({
            file: (input) => {
              filed.push(input);
              return Effect.succeed({ threadIds: moved });
            },
          }),
        ),
      ),
    ),
  );
});

// A thread read whose runs or messages are bounded by nothing but the thread.
const historyReads = (
  reads: Array<string>,
  queued?: { readonly attachments: ReadonlyArray<unknown>; readonly dispatched: Array<unknown> },
) => {
  const record = (
    fields: ReadonlyArray<string>,
    filter: ProjectionStore.ProjectionRecordFilter | undefined,
  ) => {
    if (
      fields.includes("runs") &&
      filter?.runIds === undefined &&
      filter?.runStatuses === undefined
    )
      reads.push("every run");
    if (
      fields.includes("messages") &&
      filter?.messageIds === undefined &&
      filter?.messageRunIds === undefined
    )
      reads.push("every message");
  };
  const projection = McpToolAccessTestkit.idleThreadProjection(
    McpToolAccessTestkit.liveThreadShell(threadId),
  );
  return Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
    getProjectThreadRecords: (_target, fields, filter) =>
      Effect.sync(() => record(fields, filter)).pipe(Effect.as(projection as never)),
    getThreadRecords: (_id, fields, filter) =>
      Effect.sync(() => record(fields, filter)).pipe(
        Effect.as({
          ...projection,
          runs:
            queued === undefined
              ? projection.runs
              : [{ id: "run:queued", status: "queued", userMessageId: "message:queued" }],
        } as never),
      ),
    getMessagesById: () =>
      Effect.succeed(new Map(queued === undefined ? [] : [["message:queued", queued]]) as never),
    hasReceipt: () => Effect.succeed(false),
    dispatch: (command) =>
      Effect.sync(() => queued?.dispatched.push(command)).pipe(Effect.as({ sequence: 1 } as never)),
  });
};

it.effect("t3_queue list and read load only the queued runs and their messages", () => {
  const reads: Array<string> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (args: Record<string, unknown>) =>
      server
        .callTool({ name: "t3_queue", arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    yield* call({ action: "list" });
    yield* call({ action: "read", queuedRunId: "run:queued" });
    expect(reads).toEqual([]);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(historyReads(reads)),
      ),
    ),
  );
});

it.effect("handoff analytics read only the caller's active run and its message", () => {
  const reads: Array<string> = [];
  const attachments = [{ type: "image", id: "shot", name: "shot.png" }];
  const dispatched: Array<unknown> = [];
  const recorded = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    yield* server
      .callTool({
        name: "t3_queue",
        arguments: { action: "edit", queuedRunId: "run:queued", text: "Edited" },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    yield* Deferred.await(recorded);
    expect(reads).toEqual([]);
    // The edit keeps the queued image, so `/logout` stays an ordinary prompt and is not refused.
    const attached = yield* server
      .callTool({
        name: "t3_queue",
        arguments: { action: "edit", queuedRunId: "run:queued", text: " /LOGOUT " },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(attached.isError).not.toBe(true);
    expect(dispatched).toMatchObject([{ text: "Edited" }, { text: " /LOGOUT ", attachments }]);
    expect(dispatched[0]).not.toHaveProperty("attachments");
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(historyReads(reads, { attachments, dispatched })),
        Layer.provide(
          Layer.succeed(
            AnalyticsService.AnalyticsService,
            AnalyticsService.AnalyticsService.of({
              record: () => Deferred.succeed(recorded, undefined).pipe(Effect.as(true)),
              flush: Effect.void,
              recordOwners: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
  );
});

it.effect("rejects an unknown organize target instead of archiving the calling thread", () => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const outcome = yield* server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "archive", threadIds: ["other-thread"] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.result,
      );
    expect(dispatched).toEqual([]);
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: { message: expect.stringContaining('Unknown argument "threadIds"') },
    });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: ({ threadId: id }) =>
              Effect.succeed(
                McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(id)),
              ),
            dispatch: (command) => {
              dispatched.push(command);
              return Effect.succeed({ sequence: 1 } as never);
            },
          }),
        ),
      ),
    ),
  );
});

it.effect("keeps unexpected handler defects private through the production registration", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "pin" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: "Tool execution failed due to an internal server error." },
    ]);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.die(new Error("private-storage-path")),
          }),
        ),
      ),
    ),
  ),
);

it("keeps MCP preference output allowlisted and Unicode-bounded", () => {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    privateCredential: "must-not-escape",
    sourceControlWritingStyle: {
      ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
      customInstructions: "🙂".repeat(4001),
    },
  };
  const result = EnvironmentHandlers.preferences(settings);
  expect(result).not.toHaveProperty("privateCredential");
  expect(result).not.toHaveProperty("providers");
  expect(result.sourceControlWritingStyle).toMatchObject({
    customInstructions: "🙂".repeat(4000),
    truncated: true,
  });
});

it.effect("resolves reused attachment references from stored metadata", () =>
  Effect.gen(function* () {
    const stored = ChatImageAttachment.make({
      type: "image",
      id: "owned-image",
      name: "original.png",
      mimeType: "image/png",
      sizeBytes: 12,
      source: {
        kind: "snap-shot",
        capturedAt: "2026-09-10T00:00:00.000Z",
        appName: "Terminal",
        windowTitle: "Test",
        accessibility: { format: "flat-text", text: "Stored context", truncated: false },
      },
    });
    const forged = yield* decodeMcpAttachmentInput({
      type: "image",
      id: stored.id,
      name: "changed.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 99,
    });
    const result = yield* AttachmentHandlers.resolveAttachmentReferences([forged], [stored]);
    expect(result).toEqual([stored]);
    const failure = yield* AttachmentHandlers.resolveAttachmentReferences(
      [{ ...forged, id: "other-image" }],
      [stored],
    ).pipe(Effect.flip);
    expect(failure.code).toBe("invalid_request");
  }),
);

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("mcp-core-environment"),
  requestNamespace: "client:session-1",
  thread: undefined,
  client: { sessionId: "session-1", label: "Claude Code", access },
  issuedAt: 0,
  capabilities: new Set(["orchestration", "worktree", "pull-requests", "issues"]),
});

it.effect("a client caller targets any thread within its ceiling and cannot act as a thread", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const untargeted = yield* call("t3_thread_organize", { action: "pin" }, clientScope("auto"));
    expect(declaredFailure(untargeted)).toMatchObject({ code: "target_required" });

    const pinned = yield* call(
      "t3_thread_organize",
      { action: "pin", threadId: "other-project-thread" },
      clientScope("auto"),
    );
    expect(pinned.isError).toBe(false);
    expect(pinned.structuredContent).toMatchObject({ sequence: 7 });

    const aboveCeiling = yield* call(
      "t3_thread_organize",
      { action: "pin", threadId: "other-project-thread" },
      clientScope("approval-required"),
    );
    expect(declaredFailure(aboveCeiling)).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });

    const forked = yield* call(
      "t3_thread_transfer",
      { action: "fork", sourcePoint: { type: "latest_stable" } },
      clientScope("auto"),
    );
    expect(declaredFailure(forked)).toMatchObject({ code: "target_required" });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" })),
            getProjectThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: ThreadId.make("other-project-thread"),
                  projectId: "other-project",
                  runtimeMode: "auto",
                  interactionMode: "default",
                  deletedAt: null,
                },
              } as never),
            listActiveShellIndex: () => Effect.succeed([]),
            dispatch: () => Effect.succeed({ sequence: 7, storedEvents: [] }),
          }),
        ),
      ),
    ),
  ),
);

it.effect("an MCP pin lands above every existing pin, as a client pin does", () => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  let targetPinnedAt: DateTime.Utc | null = null;
  const pinnedAt = DateTime.makeUnsafe("2026-11-10T00:00:00.000Z");
  const indexEntry = (id: string, pinned: boolean, pinOrderKey: string | null) => ({
    ...McpToolAccessTestkit.liveThreadShell(ThreadId.make(id)),
    pinnedAt: pinned ? pinnedAt : null,
    pinOrderKey,
    mayBeLive: false,
    hasRemoteTasks: false,
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const pin = server
      .callTool({
        name: "t3_thread_organize",
        arguments: { action: "pin", threadId: "pin-target" },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
        Effect.provideService(McpSchema.McpServerClient, client),
      );

    const first = yield* pin;
    expect(first.isError).toBe(false);
    const orderKey = (dispatched[0] as { readonly orderKey?: string }).orderKey;
    expect(dispatched[0]).toMatchObject({ type: "thread.pin", threadId: "pin-target" });
    // The smallest key among pinned threads is "g"; the unpinned "b" and keyless pin are ignored.
    expect(orderKey).toBe(pinOrderKeyBetween(null, "g"));

    // A thread the handler last saw pinned still gets a key: an unpin can commit
    // before this command, and the reducer ignores the key if the pin holds.
    targetPinnedAt = pinnedAt;
    const again = yield* pin;
    expect(again.isError).toBe(false);
    expect(dispatched[1]).toMatchObject({ type: "thread.pin", orderKey });
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) =>
              Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" })),
            getProjectThreadRecords: ({ threadId: id }) => {
              const projection = McpToolAccessTestkit.idleThreadProjection(
                McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" }),
              );
              return Effect.succeed({
                ...projection,
                thread: { ...projection.thread, pinnedAt: targetPinnedAt },
              });
            },
            listActiveShellIndex: () =>
              Effect.succeed([
                indexEntry("pinned-late", true, "t"),
                indexEntry("pinned-top", true, "g"),
                indexEntry("pinned-keyless", true, null),
                indexEntry("unpinned-stale-key", false, "b"),
              ]),
            dispatch: (command) => {
              dispatched.push(command);
              return Effect.succeed({ sequence: dispatched.length, storedEvents: [] });
            },
          }),
        ),
      ),
    ),
  );
});

it.effect("search names the calling thread, so an agent can tell its own match apart", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const search = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({ name: "t3_thread_search", arguments: { query: "release notes" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const fromThread = yield* search(scope);
    expect(fromThread.structuredContent).toMatchObject({
      currentThreadId: threadId,
      matches: [{ threadId }, { threadId: "earlier-thread" }],
    });

    const fromClient = yield* search(clientScope("auto"));
    expect(fromClient.structuredContent).toMatchObject({ currentThreadId: null });

    // A linked environment on an older version answers without the field.
    const fromOlderPeer = yield* decodeThreadSearchResult({
      matches: [],
    });
    expect(fromOlderPeer).toEqual({ matches: [] });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerThreadToolkit.pipe(
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Sqlite.layerMemory),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(ThreadSearch.ThreadSearch)({
            searchThreads: () =>
              Effect.succeed({
                matches: [threadId, ThreadId.make("earlier-thread")].map((id) => ({
                  threadId: id,
                  projectId: ProjectId.make("project:mcp-test"),
                  title: "Release notes",
                  source: "title" as const,
                  snippet: "",
                  messageCreatedAt: null,
                })),
              }),
          }),
        ),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Sqlite.layerMemory),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("a read-only client reads threads and is refused every write before it runs", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("read-only"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const configuration = yield* call("t3_thread_configure", {
      threadId: "other-project-thread",
    });
    expect(configuration.isError).toBe(false);
    expect(configuration.structuredContent).toMatchObject({
      runtimeMode: "auto",
      acknowledgeOnly: false,
    });
    expect(configuration.structuredContent).toMatchObject({
      autoReview: { override: "inherit", effective: null },
    });
    for (const access of ["read-only", "approval-required", "auto"] as const) {
      const denied = yield* server
        .callTool({
          name: "t3_thread_configure",
          arguments: {
            threadId: "other-project-thread",
            autoReview: { instanceId: "codex", model: "reviewer" },
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(declaredFailure(denied)).toMatchObject({ code: "capability_denied" });
    }
    for (const override of [{ instanceId: "codex", model: "reviewer" }, null, "inherit"] as const) {
      const changed = yield* server
        .callTool({
          name: "t3_thread_configure",
          arguments: {
            threadId: "other-project-thread",
            autoReview: override,
          },
        })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("full-access"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(changed.isError).toBe(false);
      expect(changed.structuredContent).toMatchObject({
        autoReview: {
          override,
          effective: override === "inherit" ? null : override,
        },
      });
    }

    for (const change of [
      { modelSelection: { instanceId: "codex", model: "reviewer" } },
      { runtimeMode: "approval-required" },
      { applyAt: "next_turn" },
      { acknowledgeOnly: true },
      { standingRole: "Do not replace the role." },
    ]) {
      const mixed = yield* server
        .callTool({
          name: "t3_thread_configure",
          arguments: { threadId: "other-project-thread", autoReview: null, ...change },
        })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("full-access"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(declaredFailure(mixed)).toMatchObject({ code: "invalid_request" });
    }

    const pinned = yield* call("t3_thread_organize", {
      action: "pin",
      threadId: "other-project-thread",
    });
    expect(declaredFailure(pinned)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);

    const configure = yield* call("t3_thread_configure", {
      threadId: "other-project-thread",
      modelSelection: { instanceId: "codex", model: "gpt-5" },
    });
    expect(declaredFailure(configure)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);

    const lowerMode = yield* call("t3_thread_configure", {
      threadId: "other-project-thread",
      runtimeMode: "approval-required",
    });
    expect(declaredFailure(lowerMode)).toMatchObject({ code: "capability_denied" });
    expect(dispatched).toEqual([]);

    const allowed = yield* server
      .callTool({
        name: "t3_thread_configure",
        arguments: { threadId: "other-project-thread", runtimeMode: "approval-required" },
      })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(allowed.isError).toBe(false);
    expect(dispatched).toEqual([
      'thread.runtime-mode.set:approval-required:MCP client "Claude Code" (session-)',
    ]);

    // Who answers a thread's messages is environment policy: full access only, both ways.
    const acknowledgeAs = (
      access: "read-only" | "auto" | "full-access",
      acknowledgeOnly: boolean,
    ) =>
      server
        .callTool({
          name: "t3_thread_configure",
          arguments: { threadId: "other-project-thread", acknowledgeOnly },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    for (const access of ["read-only", "auto"] as const) {
      expect(declaredFailure(yield* acknowledgeAs(access, true))).toMatchObject({
        code: "capability_denied",
      });
    }
    expect((yield* acknowledgeAs("full-access", true)).structuredContent).toMatchObject({
      acknowledgeOnly: true,
      autoReview: { override: "inherit", effective: null },
    });
    expect(
      (yield* call("t3_thread_configure", { threadId: "other-project-thread" })).structuredContent,
    ).toMatchObject({ acknowledgeOnly: true });
    expect(declaredFailure(yield* acknowledgeAs("auto", false))).toMatchObject({
      code: "capability_denied",
    });
    expect((yield* acknowledgeAs("full-access", false)).structuredContent).toMatchObject({
      acknowledgeOnly: false,
    });
    expect(dispatched).toHaveLength(1);
    // A standing role is a write like any other, stored apart from the thread's events.
    const roleArgs = { threadId: "other-project-thread", standingRole: "You are the build agent." };
    expect(declaredFailure(yield* call("t3_thread_configure", roleArgs))).toMatchObject({
      code: "capability_denied",
    });
    // Instructions for another agent need full access.
    const roleAs = (access: McpInvocationContext.McpClientCaller["access"], args: object) =>
      server
        .callTool({ name: "t3_thread_configure", arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    expect(declaredFailure(yield* roleAs("auto", roleArgs))).toMatchObject({
      code: "capability_denied",
    });
    expect(dispatched).toHaveLength(1);
    const roleSet = yield* roleAs("full-access", roleArgs);
    // The record names its setter by the first 8 characters of the session, never the whole id.
    const recorded = {
      standingRole: "You are the build agent.",
      standingRoleSetBy: expect.stringMatching(/^session- \(Claude Code\), \d{4}-/),
    };
    expect(roleSet.structuredContent).toMatchObject(recorded);
    expect(roleSet.structuredContent).toMatchObject({
      autoReview: { override: "inherit", effective: null },
    });
    expect(
      (yield* call("t3_thread_configure", { threadId: "other-project-thread" })).structuredContent,
    ).toMatchObject(recorded);
    expect(dispatched.at(-1)).toBe("note:Standing role set by session- (Claude Code).");
    expect(
      declaredFailure(
        yield* roleAs("full-access", { ...roleArgs, runtimeMode: "approval-required" }),
      ),
    ).toMatchObject({ code: "invalid_request" });
    expect(dispatched).toHaveLength(2);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () =>
              Effect.succeed({
                id: ThreadId.make("other-project-thread"),
                projectId: "other-project",
                deletedAt: null,
              } as never),
            getProjectThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: ThreadId.make("other-project-thread"),
                  projectId: "other-project",
                  modelSelection: { instanceId: "codex", model: "gpt-5" },
                  runtimeMode: "auto",
                  interactionMode: "default",
                  deletedAt: null,
                },
              } as never),
            acknowledgeOnly: () => Effect.succeed(acknowledgeOnly),
            setAcknowledgeOnly: (_, enabled) =>
              Effect.sync(() => {
                acknowledgeOnly = enabled;
              }),
            dispatch: (command) =>
              Effect.gen(function* () {
                if (command.type === "message.dispatch") {
                  dispatched.push(`note:${command.text}`);
                  return { sequence: 8 } as never;
                }
                const actor = yield* RuntimeModeChangeActor;
                dispatched.push(
                  `${command.type}:${command.type === "thread.runtime-mode.set" ? command.runtimeMode : ""}:${actor}`,
                );
                return { sequence: 7 } as never;
              }),
          }),
        ),
      ),
    ),
  ),
);
const dispatched: Array<string> = [];
let acknowledgeOnly = false;

it.effect("schedules a model change on a busy thread and shows it until it applies", () => {
  const commands: Array<unknown> = [];
  const busyThread = {
    id: ThreadId.make("busy-inbox"),
    projectId: "other-project",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    deletedAt: null,
  };
  const scheduled = {
    modelSelection: { instanceId: "codex", model: "gpt-6" },
    afterRunId: "run:busy",
  };
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (args: Record<string, unknown>) =>
      server
        .callTool({ name: "t3_thread_configure", arguments: { threadId: busyThread.id, ...args } })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("full-access"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const result = yield* call({ modelSelection: scheduled.modelSelection, applyAt: "next_turn" });
    expect(result.structuredContent).toEqual({
      status: "scheduled",
      afterRunId: "run:busy",
      sequence: 7,
    });
    expect(commands).toEqual([
      expect.objectContaining({ type: "thread.model-selection.set", applyAt: "next_turn" }),
    ]);
    expect((yield* call({})).structuredContent).toMatchObject({
      modelSelection: busyThread.modelSelection,
      scheduledModelSelection: scheduled,
    });

    for (const [refused, code] of [
      [{ runtimeMode: "approval-required", applyAt: "next_turn" }, "invalid_request"],
      [{ applyAt: "next_turn" }, "invalid_request"],
      [{ acknowledgeOnly: true, applyAt: "next_turn" }, "invalid_request"],
      [
        { modelSelection: { instanceId: "claudeAgent", model: "opus" }, applyAt: "next_turn" },
        "invalid_request",
      ],
      [
        { modelSelection: { instanceId: "codex", model: "gpt-9" }, applyAt: "next_turn" },
        "model_unavailable",
      ],
    ] as const) {
      expect(declaredFailure(yield* call(refused)), JSON.stringify(refused)).toMatchObject({
        code,
      });
    }
    expect(commands).toHaveLength(1);
  }).pipe(
    Effect.provide(
      layerThreadToolkitWithProviders(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            { instanceId: "codex", models: [{ slug: "gpt-5" }, { slug: "gpt-6" }] } as never,
          ]),
        }),
      ).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(busyThread as never),
            acknowledgeOnly: () => Effect.succeed(false),
            getProjectThreadRecords: () =>
              Effect.succeed({
                thread: {
                  ...busyThread,
                  ...(commands.length === 0 ? {} : { scheduledModelSelection: scheduled }),
                },
              } as never),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: 7 } as never;
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("only a full-access client may change a thread's own agent mode", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const picks: Array<unknown> = [];
    const configure = (access: "approval-required" | "full-access", mode: string) =>
      server
        .callTool({
          name: "t3_thread_configure",
          arguments: {
            threadId: "agent-thread",
            modelSelection: {
              instanceId: "acp-agent",
              model: "default",
              options: [{ id: "_t3/session-mode", value: mode }],
            },
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(
            ThreadManagement.ThreadManagementService,
            ThreadManagement.ThreadManagementService.of({
              getThreadShell: () =>
                Effect.succeed({
                  id: ThreadId.make("agent-thread"),
                  projectId: "project",
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  deletedAt: null,
                } as never),
              getProjectThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: ThreadId.make("agent-thread"),
                    projectId: "project",
                    providerInstanceId: "acp-agent",
                    modelSelection: {
                      instanceId: "acp-agent",
                      model: "default",
                      options: [{ id: "_t3/session-mode", value: "ask" }],
                    },
                    runtimeMode: "approval-required",
                    interactionMode: "default",
                    deletedAt: null,
                  },
                } as never),
              dispatch: (command: { readonly modelSelection?: unknown }) =>
                Effect.sync(() => {
                  picks.push(command.modelSelection);
                  return { sequence: 7 } as never;
                }),
            } as never),
          ),
        );

    expect(declaredFailure(yield* configure("approval-required", "yolo"))).toMatchObject({
      code: "runtime_mode_escalation_denied",
    });
    expect(picks).toEqual([]);

    // The mode the thread already runs in can be sent again.
    expect((yield* configure("approval-required", "ask")).isError).toBe(false);
    expect((yield* configure("full-access", "yolo")).isError).toBe(false);
    expect(picks).toHaveLength(2);
  }).pipe(
    Effect.provide(
      layerThreadToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
      ),
    ),
  ),
);

it.effect("hides act-as-caller tools from a client caller", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const error = yield* server
      .callTool({
        name: "delegate_task",
        arguments: { task: "Review", mode: "async" },
      })
      .pipe(
        Effect.flip,
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(error.message).toContain("Tool 'delegate_task' not found");
  }).pipe(
    Effect.provide(
      layerOrchestratorToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
        Layer.provide(
          Layer.merge(
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            HandoffTestkit.layerUnused,
          ),
        ),
      ),
    ),
  ),
);

it.effect("a caller cannot rewrite a scheduled task that runs above its own modes", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const update = yield* call("schedule_task", {
      scheduledTaskId: "task-full-access",
      prompt: "Run something else",
    });
    expect(declaredFailure(update)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const remove = yield* call("delete_scheduled_task", { scheduledTaskId: "task-full-access" });
    expect(declaredFailure(remove)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    const allowed = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      enabled: false,
    });
    expect(allowed.isError).toBe(false);
    const fresh = yield* call("schedule_task", {
      scheduledTaskId: "task-auto",
      freshSession: true,
    });
    expect(fresh.structuredContent).toMatchObject({ freshSession: true });
    const incomplete = yield* call("schedule_task", { prompt: "Run nightly" });
    expect(declaredFailure(incomplete)).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      layerOrchestratorToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
        Layer.provide(
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            list: () =>
              Effect.succeed({
                tasks: [
                  scheduledTask("task-full-access", "full-access"),
                  scheduledTask("task-auto", "auto"),
                ],
              }),
            upsert: (input) =>
              Effect.succeed({
                task: { ...(scheduledTask(input.id ?? "task-auto", "auto") as object), ...input },
              } as never),
          }),
        ),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(
          Layer.merge(
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            HandoffTestkit.layerUnused,
          ),
        ),
      ),
    ),
  ),
);

it.effect.each([
  {
    scenario: "explains why a webhook task cannot run manually",
    tasks: [
      {
        ...Schema.decodeSync(ScheduledTask)(scheduledTask("task-webhook", "full-access")),
        schedule: { type: "webhook" as const, signature: null },
      },
    ],
    error: new ScheduledTaskError({
      message: "Webhook tasks run when their URL receives a request.",
      cause: new Error("private-webhook-cause"),
    }),
    code: "orchestration_error",
    message: "Webhook tasks run when their URL receives a request.",
  },
  {
    scenario: "reports a missing task before trying to run it",
    tasks: [],
    error: new ScheduledTaskError({ message: "must not run a missing task" }),
    code: "invalid_request",
    message: "The scheduled task was not found.",
  },
])("run_scheduled_task_now $scenario", ({ tasks, error, code, message }) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "run_scheduled_task_now", arguments: { taskId: "task-webhook" } })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(declaredFailure(result)).toEqual({ _tag: "OrchestratorMcpFailure", code, message });
    expect(JSON.stringify(result)).not.toContain("private-");
  }).pipe(
    Effect.provide(
      McpHttpServer.layerThreadToolkit.pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Sqlite.layerMemory),
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({})),
        Layer.provide(
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            list: () => Effect.succeed({ tasks }),
            runNow: () => Effect.fail(error),
          }),
        ),
      ),
    ),
  ),
);

it.effect("run_scheduled_task_now reports why a started run failed to dispatch", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "run_scheduled_task_now", arguments: { taskId: "task-full-access" } })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      threadId: null,
      lastRunStatus: "failed",
      lastRunError: "the provider is disabled",
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerThreadToolkit.pipe(
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Sqlite.layerMemory),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({})),
        Layer.provide(
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({
            list: () =>
              Effect.succeed({ tasks: [scheduledTask("task-full-access", "full-access")] }),
            runNow: () =>
              Effect.succeed({
                threadId: null,
                task: {
                  ...(scheduledTask("task-full-access", "full-access") as object),
                  lastRunStatus: "failed" as const,
                  lastRunError: "the provider is disabled",
                },
              } as never),
          }),
        ),
      ),
    ),
  ),
);

function scheduledTask(id: string, runtimeMode: "auto" | "full-access"): never {
  return {
    id,
    title: id,
    prompt: "Check the build",
    enabled: true,
    projectId: "project-a",
    threadId: null,
    schedule: { type: "interval", everyMs: 3_600_000 },
    workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode,
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    nextRunAt: null,
    lastRunStatus: "never",
    lastRunAt: null,
    lastRunThreadId: null,
    lastRunError: null,
    runCount: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  } as never;
}

it.effect.each(["t3_thread_interrupt", "t3_workflow_stop"])(
  "a caller cannot use %s on a thread that runs above its own modes",
  (toolName) =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: toolName,
          arguments: {
            threadId: "full-access-thread",
            ...(toolName === "t3_workflow_stop" ? { subagentId: "workflow-coordinator" } : {}),
          },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope("auto")),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(declaredFailure(result)).toMatchObject({ code: "runtime_mode_escalation_denied" });
    }).pipe(
      Effect.provide(
        layerOrchestratorToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  projectId: "project-a",
                  deletedAt: null,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                } as never),
              getProjectThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: ThreadId.make("full-access-thread"),
                    projectId: "project-a",
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    deletedAt: null,
                  },
                  runs: [],
                } as never),
              stopWorkflow: () => Effect.die("workflow stop must not dispatch above the ceiling"),
              interruptThread: () => Effect.die("interrupt must not dispatch above the ceiling"),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
          Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
          Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
          Layer.provide(Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({})),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
          Layer.provide(
            Layer.merge(
              Layer.mock(RemoteDelegation.RemoteDelegation)({}),
              HandoffTestkit.layerUnused,
            ),
          ),
          Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
          Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
          Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        ),
      ),
    ),
);

it.effect(
  "t3_background_wait marks work from a turn Claude started before T3 started its run and reports unmatched tasks as task_not_found",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const callWait = (taskIds: ReadonlyArray<string>) =>
        server.callTool({ name: "t3_background_wait", arguments: { taskIds } }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            capabilities: new Set<McpInvocationContext.McpCapability>([
              "orchestration",
              "background-wait",
            ]),
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const result = yield* callWait(["checks"]);
      expect(result.structuredContent).toEqual({ matched: ["checks"], unmatched: [] });
      const missing = yield* callWait(["missing"]);
      expect(declaredFailure(missing)).toMatchObject({ code: "task_not_found" });
    }).pipe(
      Effect.provide(
        layerOrchestratorToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) =>
                Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { activeRunId: null })),
              awaitBackgroundTasks: ({ threadId, taskIds }) =>
                taskIds.includes("checks")
                  ? Effect.succeed({ matched: taskIds, unmatched: [] })
                  : Effect.fail(
                      new ThreadManagement.ThreadManagementBackgroundWaitError({
                        threadId,
                        reason: "unmatched",
                      }),
                    ),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
          Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
          Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
          Layer.provide(
            Layer.merge(
              Layer.mock(RemoteDelegation.RemoteDelegation)({}),
              HandoffTestkit.layerUnused,
            ),
          ),
          Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
          Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
          Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        ),
      ),
    ),
);

it.effect("discovers workflow stop targets and requires orchestration capability", () => {
  const threadId = ThreadId.make("workflow-parent");
  const shell = McpToolAccessTestkit.liveThreadShell(threadId);
  const subagentId = NodeId.make("workflow-coordinator");
  const itemId = TurnItemId.make("workflow-coordinator-activity");
  const row: OrchestrationV2ProjectedTurnItem = {
    position: 0,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: itemId,
    item: {
      id: itemId,
      threadId,
      runId: shell.activeRunId,
      nodeId: subagentId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "running",
      title: "Workflow: checkout review",
      startedAt: shell.createdAt,
      completedAt: null,
      updatedAt: shell.updatedAt,
      type: "subagent",
      subagentId,
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: ThreadId.make("workflow-child"),
      prompt: "Review checkout",
      result: null,
    },
  };
  const stopped: Array<{ readonly threadId: ThreadId; readonly subagentId: string }> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const scope = clientScope("full-access");
    const read = yield* server
      .callTool({ name: "t3_thread_read", arguments: { threadId, view: "activity" } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(read.isError).toBe(false);
    const result = yield* decodeThreadReadResult(read.structuredContent);
    expect(result.items[0]?.subagentId).toBe(subagentId);
    expect(result.revision).toBe(7);
    const unchanged = yield* server
      .callTool({ name: "t3_thread_read", arguments: { threadId, sinceRevision: 7 } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(unchanged.structuredContent).toMatchObject({
      revision: 7,
      items: [],
      hasMore: false,
      nextPosition: null,
    });
    // A page past the first is still read, so a caller paging with a stored revision gets items.
    const paged = yield* server
      .callTool({
        name: "t3_thread_read",
        arguments: { threadId, view: "activity", sinceRevision: 7, afterPosition: 0 },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect((yield* decodeThreadReadResult(paged.structuredContent)).items).toHaveLength(1);
    const call = (invocation: McpInvocationContext.McpInvocationScope) =>
      server
        .callTool({
          name: "t3_workflow_stop",
          arguments: { threadId, subagentId: result.items[0]?.subagentId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const denied = yield* call({ ...scope, capabilities: new Set(["worktree"]) });
    expect(declaredFailure(denied)).toMatchObject({ code: "capability_denied" });
    expect(stopped).toEqual([]);
    const allowed = yield* call(scope);
    expect(allowed.isError).toBe(false);
    expect(stopped).toEqual([{ threadId: "workflow-parent", subagentId: "workflow-coordinator" }]);
  }).pipe(
    Effect.provide(
      layerOrchestratorToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: () =>
              Effect.succeed(McpToolAccessTestkit.idleThreadProjection(shell)),
            getThreadEventSequence: () => Effect.succeed(7),
            getRunCount: () => Effect.succeed(1),
            getTimelinePage: () =>
              Effect.succeed({ items: [row], totalItems: 1, hasMore: false, hasEarlier: false }),
            stopWorkflow: (input) =>
              Effect.sync(() => {
                stopped.push(input);
              }),
          }),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
        Layer.provide(
          Layer.merge(
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            HandoffTestkit.layerUnused,
          ),
        ),
      ),
    ),
  );
});

it.effect("attachment sends retain authenticated client attribution", () => {
  const sent: ThreadManagement.ThreadManagementSendInput[] = [];
  const shell = McpToolAccessTestkit.liveThreadShell(ThreadId.make("attachment-target"));
  const attachment = {
    type: "image",
    id: "stored-image",
    name: "shot.png",
    mimeType: "image/png",
    sizeBytes: 4,
  } as const;
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    yield* server
      .callTool({
        name: "t3_thread_send_attachments",
        arguments: {
          threadId: shell.id,
          attachments: [attachment],
        },
      })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          clientScope("full-access"),
        ),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.senderThreadId).toBeUndefined();
    expect(sent[0]?.senderClient).toMatchObject({
      clientLabel: "Claude Code",
      kind: "outside-client",
      access: "full-access",
    });
    expect(sent[0]?.senderClient?.sessionId).toBe("session-");
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => Effect.succeed(shell),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...McpToolAccessTestkit.idleThreadProjection(shell),
                messages: [
                  {
                    id: MessageId.make("stored-message"),
                    threadId: shell.id,
                    runId: null,
                    nodeId: null,
                    role: "user",
                    text: "",
                    attachments: [attachment],
                    streaming: false,
                    createdAt: shell.createdAt,
                    updatedAt: shell.updatedAt,
                    createdBy: "user",
                    creationSource: "web",
                  },
                ],
              }),
            sendToThread: (input) => {
              sent.push(input);
              return Effect.fail(
                new OrchestratorCommandRejectedError({
                  commandId: input.commandId,
                  commandType: "message.dispatch",
                }),
              );
            },
          }),
        ),
        Layer.provide(AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-attachment-sender-" }),
        ),
        Layer.provide(
          DocumentText.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  );
});

it.effect("only the caller that prepared a pending upload can discard it", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (
      name: string,
      args: Record<string, unknown>,
      invocation: McpInvocationContext.McpInvocationScope,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const prepared = yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "shot.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );
    const { attachmentId } = prepared.structuredContent as { readonly attachmentId: string };
    const otherThread = {
      ...scope,
      requestNamespace: "other-session",
      thread: { ...scope.thread!, threadId: ThreadId.make("other-thread") },
    };

    const refused = yield* call("t3_attachment_discard", { attachmentId }, otherThread);
    expect(declaredFailure(refused)).toMatchObject({ code: "invalid_request" });

    yield* TestClock.adjust(24 * 60 * 60 * 1000 + 5 * 60_000);
    yield* call(
      "t3_attachment_prepare_upload",
      { upload: { name: "later.png", mimeType: "image/png", sizeBytes: 4 } },
      scope,
    );

    const discarded = yield* call(
      "t3_attachment_discard",
      { attachmentId },
      { ...scope, requestNamespace: "mcp-core-session-2" },
    );
    expect(discarded.isError).toBe(false);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-attachment-" })),
        Layer.provide(
          DocumentText.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  ),
);

const sendTargetId = ThreadId.make("send-target-thread");
const sendCommand = {
  commandId: CommandId.make("mcp-core-send"),
  commandType: "message.dispatch",
};

it.effect.each([
  {
    outcome: "says that the missing workspace could not be recreated",
    refusal: new ThreadManagement.ThreadManagementWorktreeRestoreError({
      threadId: sendTargetId,
      cause: new Error("The branch no longer exists."),
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "thread_not_sendable",
      message:
        "Couldn't recreate the missing workspace of thread send-target-thread, so the message was not sent. The branch no longer exists.",
    },
  },
  {
    outcome: "passes on the text reason of an orchestrator rejection",
    refusal: new OrchestratorCommandRejectedError({
      ...sendCommand,
      cause: "Thread send-target-thread is deleted.",
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "Thread send-target-thread is deleted.",
    },
  },
  {
    outcome: "keeps an internal dispatch cause private",
    refusal: new OrchestratorDispatchError({
      ...sendCommand,
      cause: new Error("private-storage-path"),
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "The operation could not be completed.",
    },
  },
])("t3_thread_send_attachments $outcome", ({ refusal, reply }) => {
  const stored = ChatImageAttachment.make({
    type: "image",
    id: "owned-image",
    name: "original.png",
    mimeType: "image/png",
    sizeBytes: 12,
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "t3_thread_send_attachments",
        arguments: { threadId: sendTargetId, message: "See the file.", attachments: [stored] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(declaredFailure(result)).toEqual(reply);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...McpToolAccessTestkit.idleThreadProjection(
                  McpToolAccessTestkit.liveThreadShell(sendTargetId),
                ),
                messages: [{ attachments: [stored] }],
              } as never),
            sendToThread: () => Effect.fail(refusal),
          }),
        ),
        Layer.provide(AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-attachment-" })),
        Layer.provide(
          DocumentText.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  );
});

it.effect(
  "t3_thread_list settled:false with an empty statuses list lists the unsettled threads",
  () => {
    const unsettled = McpToolAccessTestkit.liveThreadShell(ThreadId.make("unsettled-thread"));
    const settled = {
      ...McpToolAccessTestkit.liveThreadShell(ThreadId.make("settled-thread")),
      settledOverride: "settled",
    } as const;
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const result = yield* server
        .callTool({
          name: "t3_thread_list",
          arguments: { projectId: unsettled.projectId, settled: false, statuses: [] },
        })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("full-access"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        threads: [{ threadId: unsettled.id, settled: false, pendingRequestCount: 2 }],
        total: 1,
      });
    }).pipe(
      Effect.provide(
        layerOrchestratorToolkit.pipe(
          Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              listProjectThreads: () => Effect.succeed([unsettled, settled]),
              getPendingRuntimeRequestCounts: () => Effect.succeed({ [unsettled.id]: 2 }),
              getShellSnapshot: () => Effect.succeed({ threads: [unsettled, settled] } as never),
            }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
          Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
          Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
          Layer.provide(HandoffTestkit.layerUnused),
          Layer.provide(Layer.mock(ScratchThreadPromotion.ScratchThreadPromotion)({})),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              getById: (projectId) =>
                Effect.succeedSome({
                  id: projectId,
                  title: "MCP test",
                  workspaceRoot: "/repo",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-10-18T00:00:00.000Z",
                  updatedAt: "2026-10-18T00:00:00.000Z",
                  deletedAt: null,
                }),
            }),
          ),
          Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
          Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
          Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
          Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
          Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
        ),
      ),
    );
  },
);

it.effect("presets are read by any caller and changed only with full access", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const call = (args: object, access: McpInvocationContext.McpClientCaller["access"]) =>
      server
        .callTool({ name: "t3_preset", arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(access)),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const save = { action: "save", name: "worker", standingRole: "Be brief." };
    expect(declaredFailure(yield* call(save, "read-only"))).toMatchObject({
      code: "capability_denied",
    });
    expect(declaredFailure(yield* call(save, "auto"))).toMatchObject({
      code: "capability_denied",
    });
    expect((yield* call({ action: "list" }, "read-only")).structuredContent).toEqual({
      presets: [],
    });
    expect((yield* call(save, "full-access")).isError).toBe(false);
    expect(
      (yield* call({ action: "read", name: "worker" }, "read-only")).structuredContent,
    ).toMatchObject({
      name: "worker",
      standingRole: "Be brief.",
      updatedBy: "session- (Claude Code)",
    });
  }).pipe(
    Effect.provide(
      McpHttpServer.layerPresetToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Sqlite.layerMemory),
      ),
    ),
  ),
);
