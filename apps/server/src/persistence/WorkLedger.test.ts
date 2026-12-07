import { ThreadId, TurnItemId, WorkLedgerUpsertInput } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import LedgerMigration from "./ForkMigrations/010_WorkLedgerPortfolio.ts";
import BaseLedgerMigration from "./ForkMigrations/002_WorkLedger.ts";
import HygieneMigration from "./ForkMigrations/013_WorkLedgerHygiene.ts";
import * as TestClock from "effect/testing/TestClock";
import * as Sqlite from "./Sqlite.ts";
import * as WorkLedger from "./WorkLedger.ts";

const decodeUpsert = Schema.decodeUnknownSync(WorkLedgerUpsertInput);

it.effect(
  "upserts by stable key, preserves omitted fields, clears values and pages filtered rows",
  () =>
    Effect.gen(function* () {
      const ledger = yield* WorkLedger.WorkLedger;
      yield* TestClock.setTime(0);
      expect((yield* ledger.upsert({ key: "missing" }, "session-a").pipe(Effect.flip)).code).toBe(
        "invalid_request",
      );
      const first = yield* ledger.upsert(
        {
          key: "a",
          title: "Ship batch",
          ownerKind: "jarvis",
          ownerName: "chief",
          blocker: "CI",
          links: ["https://example.com/pr/1"],
        },
        "session-a",
      );
      yield* TestClock.setTime(1000);
      const { warnings, ...updated } = yield* ledger.upsert(
        { key: "a", status: "done", blocker: null },
        "thread-b",
      );
      expect(warnings).toEqual([]);
      expect(updated).toMatchObject({
        title: first.title,
        ownerKind: first.ownerKind,
        ownerName: first.ownerName,
        status: "done",
        blocker: null,
        links: first.links,
        createdAt: first.createdAt,
        updatedBy: "thread-b",
      });
      expect(updated.updatedAt).not.toBe(first.updatedAt);
      yield* ledger.upsert({ key: "a", ownerThreadId: ThreadId.make("coordinator") }, "session-a");
      expect(yield* ledger.forThread("coordinator")).toEqual([]);
      yield* ledger.upsert({ key: "a", status: "open" }, "session-a");
      expect((yield* ledger.forThread("coordinator")).map((row) => row.key)).toEqual(["a"]);
      expect(yield* ledger.forThread("other")).toEqual([]);
      yield* ledger.upsert({ key: "a", status: "done", ownerThreadId: null }, "thread-b");
      yield* ledger.upsert(
        { key: "b", title: "Other", ownerKind: "human", ownerName: "Chris" },
        "session-b",
      );
      const page = yield* ledger.query({ limit: 1 });
      expect(page.items.map((item) => item.key)).toEqual(["a"]);
      expect(page.nextCursor).toBe("a");
      expect(
        (yield* ledger.query({ cursor: page.nextCursor!, limit: 1 })).items.map((item) => item.key),
      ).toEqual(["b"]);
      expect(
        (yield* ledger.query({
          status: "done",
          ownerKind: "jarvis",
          ownerName: "chief",
          updatedSince: first.updatedAt,
        })).items.map(({ provenance: _provenance, ...row }) => row),
      ).toEqual([updated]);
      expect((yield* ledger.query({ ownerKind: "vision" })).items).toEqual([]);
      // An offset timestamp names the same instant as its UTC form.
      const offset = DateTime.formatIsoOffset(
        DateTime.setZone(
          DateTime.makeUnsafe(updated.updatedAt),
          DateTime.zoneMakeOffset(7 * 3600_000),
        ),
      );
      expect(
        (yield* ledger.query({ updatedSince: offset })).items.map((item) => item.key),
      ).toContain("a");
      // Thread ids from create_threads can be longer than a display name.
      const longCaller = `thread:${"x".repeat(300)}`;
      expect((yield* ledger.upsert({ key: "a", nextAction: "Review" }, longCaller)).updatedBy).toBe(
        longCaller,
      );
      const fullLinks = Array.from({ length: 100 }, (_, index) => `https://example.com/${index}`);
      yield* ledger.upsert({ key: "a", links: fullLinks }, "caller");
      const beforeOverflow = yield* ledger.history({ key: "a" });
      expect(
        yield* ledger
          .upsert({ key: "a", addLinks: ["https://example.com/overflow"] }, "caller")
          .pipe(Effect.flip),
      ).toMatchObject({
        code: "invalid_request",
        message: "A ledger item can have at most 100 links.",
      });
      expect((yield* ledger.query({})).items[0]!.links).toEqual(fullLinks);
      expect(yield* ledger.history({ key: "a" })).toEqual(beforeOverflow);
    }).pipe(Effect.provide(WorkLedger.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect(
  "filters waits and due checks, normalizes links and records every upsert atomically",
  () =>
    Effect.gen(function* () {
      const ledger = yield* WorkLedger.WorkLedger;
      yield* TestClock.setTime(1000);
      const first = yield* ledger.upsert(
        {
          key: "wait",
          title: "Wait",
          ownerKind: "t3",
          ownerName: "worker",
          ownerThreadId: ThreadId.make("t3-thread://v1/missing"),
          links: [
            "https://app.t3.codes/threads/env-1/also-missing",
            "[remote](<t3-thread://v2/remote/thread>)",
            "[local](<t3-thread://v1/angle-missing>)",
            "[review](https://example.com/pr/old)",
          ],
          waitReason: "external",
          nextCheckAt: "1970-01-01T01:00:00+01:00",
        },
        "caller-a",
      );
      expect(first.ownerThreadId).toBe("missing");
      expect(first.links).toEqual([
        "t3-thread://v2/env-1/also-missing",
        "t3-thread://v2/remote/thread",
        "t3-thread://v1/angle-missing",
        "[review](https://example.com/pr/old)",
      ]);
      expect(first.warnings).toHaveLength(4);
      expect(
        (yield* ledger.query({ due: true, waitReason: "external" })).items.map((item) => item.key),
      ).toEqual(["wait"]);
      expect((yield* ledger.query({ due: false })).items).toEqual([]);
      const change = { key: "wait", waitReason: null, nextCheckAt: null } as const;
      yield* ledger.upsert(change, "caller-b");
      const { provenance: _provenance, ...unchanged } = (yield* ledger.query({})).items[0]!;
      yield* TestClock.setTime(2000);
      expect(yield* ledger.upsert({ key: "wait" }, "caller-c")).toEqual({
        ...unchanged,
        warnings: expect.any(Array),
      });
      const page = yield* ledger.history({ key: "wait", limit: 1 });
      expect(page.items[0]).toMatchObject({
        changedBy: "caller-a",
        changes: { title: { before: null, after: "Wait" } },
      });
      expect(page.items[0]!.changes).not.toHaveProperty("lastRunId");
      expect(page.items[0]!.changes).not.toHaveProperty("approvalNote");
      const rest = yield* ledger.history({ key: "wait", cursor: page.nextCursor! });
      expect(rest.items[0]).toMatchObject({
        changedBy: "caller-b",
        changes: {
          waitReason: { before: "external", after: null },
          nextCheckAt: { before: "1970-01-01T00:00:00.000Z", after: null },
        },
      });
      expect(rest.items).toHaveLength(1);
      expect((yield* ledger.query({ waitReason: null })).items).toHaveLength(1);
      expect((yield* ledger.query({ due: true })).items).toEqual([]);
      const before = yield* ledger.history({ key: "wait" });
      expect(
        (yield* ledger
          .upsert(
            {
              key: "wait",
              ownerThreadId: ThreadId.make("t3-thread://v2/other-environment/worker"),
            },
            "caller-c",
          )
          .pipe(Effect.flip)).code,
      ).toBe("invalid_request");
      yield* ledger.upsert({ key: "wait", nextCheckAt: "invalid" }, "caller-c").pipe(Effect.flip);
      expect(yield* ledger.history({ key: "wait" })).toEqual(before);
      const sender = {
        sessionId: "12345678",
        clientLabel: "Coordinator",
        kind: "outside-client",
        access: "full-access",
      } as const;
      const args = {
        tool: "t3_thread_send",
        arguments: { threadId: "worker", message: "Exact payload", mode: "queue" },
      };
      const links = yield* ledger.upsert(
        {
          key: "wait",
          addLinks: ["https://example.com/pr/1", "t3-thread://v1/angle-missing"],
          removeLinks: ["[remote](<t3-thread://v2/remote/thread>)", "https://example.com/pr/old"],
          handoffArgs: args,
        },
        "12345678-full-session",
        sender,
      );
      expect(links.links).toEqual([
        "t3-thread://v2/env-1/also-missing",
        "t3-thread://v1/angle-missing",
        "https://example.com/pr/1",
      ]);
      expect((yield* ledger.query({})).items[0]!.handoffArgs).toEqual(args);
      const history = yield* ledger.history({ key: "wait" });
      expect(history.items.at(-1)).toMatchObject({
        changedBy: "12345678-full-session",
        changedByClient: sender,
        changes: { handoffArgs: { before: null, after: args } },
      });
      const cleared = yield* ledger.upsert(
        decodeUpsert({ key: "wait", handoffArgs: null }),
        "caller-c",
      );
      expect(cleared.handoffArgs).toBeNull();
      expect((yield* ledger.history({ key: "wait" })).items.at(-1)!.changes.handoffArgs).toEqual({
        before: args,
        after: null,
      });
      expect(
        decodeUpsert({ key: "wait", handoffArgs: { payload: "x".repeat(4082) } }).handoffArgs,
      ).toEqual({ payload: "x".repeat(4082) });
      for (const handoffArgs of [
        { payload: "x".repeat(4083) },
        { payload: "🎉".repeat(1021) },
        { bad: undefined },
        { bad: NaN },
      ]) {
        expect(() => decodeUpsert({ key: "wait", handoffArgs })).toThrow();
      }
      expect(yield* ledger.upsert({ key: "wait", status: "blocked" }, "caller-c")).toMatchObject({
        waitReason: "decision",
        warnings: expect.arrayContaining([expect.stringContaining("defaulted")]),
      });
      for (const blocker of ["BLOCKED_TECH: tool offline", "WAIT_DECISION: choose route"]) {
        for (const waitReason of ["external", "natural"] as const) {
          expect(
            (yield* ledger.upsert({ key: "wait", blocker, waitReason }, "caller-c")).warnings,
          ).toContainEqual(expect.stringContaining("contradicts"));
          expect(
            (yield* ledger.upsert({ key: "wait", nextAction: "Review" }, "caller-c")).warnings,
          ).not.toContainEqual(expect.stringContaining("contradicts"));
          expect(
            (yield* ledger.upsert({ key: "wait", status: "blocked" }, "caller-c")).warnings,
          ).toContainEqual(expect.stringContaining("contradicts"));
        }
      }
    }).pipe(Effect.provide(WorkLedger.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect(
  "joins bounded portfolio results and tracks terminal runs without changing ledger status",
  () =>
    Effect.gen(function* () {
      const ledger = yield* WorkLedger.WorkLedger;
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.setTime(0);
      yield* ledger.upsert(
        {
          key: "run-key",
          title: "Run",
          ownerKind: "t3",
          ownerName: "worker",
          ownerThreadId: ThreadId.make("worker-thread"),
          status: "blocked",
        },
        "caller",
      );
      yield* sql`INSERT INTO work_ledger_history (work_key, changed_at, changed_by, changes_json)
        VALUES ('run-key', '1970-01-01T00:00:00.000Z', 'fixture', '{"approval":{"before":null,"after":{"approvedBy":"user"}}}')`;
      yield* ledger.upsert(
        { key: "done", title: "Done", ownerKind: "human", ownerName: "Chris", status: "done" },
        "caller",
      );
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
      VALUES ('run-1', 'worker-thread', 1, 'codex', 'codex', 'running', '1970-01-01T00:00:00.000Z', '{"clientRequestId":"run-key"}')`;
      expect(
        (yield* ledger.query({})).items.find((item) => item.key === "run-key")!.lastRunId,
      ).toBeNull();
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = '1970-01-01T00:00:01.000Z' WHERE run_id = 'run-1'`;
      expect(
        (yield* ledger.query({ updatedSince: "1970-01-01T00:00:01.000Z" })).items.map(
          (item) => item.key,
        ),
      ).toEqual(["run-key"]);
      yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('result-1', 'worker-thread', 'run-1', 'assistant', 0, '1970-01-01T00:00:01.000Z', '1970-01-01T00:00:01.000Z', '{"text":"Completed the batch"}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      VALUES ('request-1', 'worker-thread', 'node-1', 'question', 'pending', '1970-01-01T00:00:01.000Z', '{}')`;
      yield* TestClock.setTime(25 * 60 * 60 * 1000);
      const portfolio = yield* ledger.portfolio({ limit: 1 });
      expect(portfolio.items).toHaveLength(1);
      expect(portfolio.items[0]).toMatchObject({
        item: {
          key: "run-key",
          status: "blocked",
          lastRunId: "run-1",
          lastRunStatus: "completed",
          lastRunAt: "1970-01-01T00:00:01.000Z",
        },
        latestRunStatus: "completed",
        pendingRequestCount: 1,
        resultExcerpt: "Completed the batch",
        staleWorker: true,
      });
      yield* ledger.upsert(
        { key: "z", title: "No thread", ownerKind: "human", ownerName: "Chris" },
        "caller",
      );
      yield* sql`INSERT INTO work_ledger_history (work_key, changed_at, changed_by, changes_json)
        VALUES ('z', '1970-01-02T01:00:00.000Z', 'fixture', '{"approval":{"before":null,"after":{"approvedBy":"user"}}}')`;
      const page = yield* ledger.portfolio({ limit: 1 });
      yield* ledger.upsert({ key: "run-key" }, "caller");
      yield* sql`UPDATE orchestration_v2_projection_runs SET completed_at = '1970-01-01T00:00:02.000Z' WHERE run_id = 'run-1'`;
      expect(
        (yield* ledger.query({})).items.find((item) => item.key === "run-key")!.updatedAt,
      ).toBe("1970-01-01T00:00:02.000Z");
      expect(page.nextCursor).toBe("run-key");
      expect((yield* ledger.portfolio({ cursor: page.nextCursor! })).items[0]).toMatchObject({
        item: { key: "z" },
        staleWorker: false,
      });
      yield* sql`UPDATE orchestration_v2_projection_runs SET completed_at = '1969-12-31T23:59:59.000Z', status = 'failed' WHERE run_id = 'run-1'`;
      expect(
        (yield* ledger.query({})).items.find((item) => item.key === "run-key")!.lastRunStatus,
      ).toBe("completed");
      for (const status of ["blocked", "open", "blocked"] as const) {
        yield* ledger.upsert({ key: "z", status }, "caller");
      }
      expect((yield* ledger.portfolio({ cursor: "run-key" })).items[0]).toMatchObject({
        openBlockedFlips24h: 3,
        flapping: false,
      });
      yield* ledger.upsert({ key: "z", status: "open" }, "caller");
      yield* ledger.upsert({ key: "z", nextAction: "No status change" }, "caller");
      expect((yield* ledger.portfolio({ cursor: "run-key" })).items[0]).toMatchObject({
        openBlockedFlips24h: 4,
        flapping: true,
      });
      yield* TestClock.adjust(24 * 60 * 60 * 1000 + 1);
      expect((yield* ledger.portfolio({ cursor: "run-key" })).items[0]).toMatchObject({
        openBlockedFlips24h: 0,
        flapping: false,
      });
    }).pipe(Effect.provide(WorkLedger.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("records Chris's dialog answer only for the row it names, and withdraws it", () =>
  Effect.gen(function* () {
    const ledger = yield* WorkLedger.WorkLedger;
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(0);
    const at = "1970-01-01T00:00:00.000Z";
    for (const [threadId, deletedAt] of [
      ["chris-thread", null],
      ["deleted-thread", at],
    ] as const)
      yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title,
        default_provider, runtime_mode, interaction_mode, created_at, updated_at, deleted_at, payload_json)
        VALUES (${threadId}, 'project', ${threadId}, 'codex', 'full-access', 'default', ${at}, ${at}, ${deletedAt}, '{}')`;
    for (const [ordinal, runId, status] of [
      [1, "run-1", "completed"],
      [2, "run-2", "completed"],
      [3, "run-undone", "rolled_back"],
    ] as const)
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
        VALUES (${runId}, 'chris-thread', ${ordinal}, 'codex', 'codex', ${status}, ${at}, '{}')`;
    const item = (id: string, fields: object, threadId = "chris-thread") => {
      const payload = {
        id,
        threadId,
        runId: "run-1",
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        ...fields,
      };
      return sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${id}, ${threadId}, 0, ${(fields as { type: string }).type}, 'completed', ${at}, ${JSON.stringify(payload)})`;
    };
    const owner = { sessionId: "chrismac", clientLabel: "Chris's Mac" };
    const ship = { kind: "option", label: "Ship", description: "Deploy the failover fix." };
    const question = (id: string, text: string) => ({
      id,
      header: id,
      question: text,
      options: [{ label: "Ship", description: "Deploy the failover fix." }],
    });
    // The question text and quotes are the answer-time snapshot; the live text must not matter.
    const dialog = (
      id: string,
      text: string,
      answer: Record<string, unknown> | undefined,
      fields: object = {},
    ) =>
      item(id, {
        type: "user_input_request",
        requestId: id,
        questions: [question("approach", "Changed after the answer")],
        ...(answer === undefined
          ? {}
          : {
              questionAnswer: {
                requestId: id,
                answers: { approach: "Ship" },
                attachmentsByQuestionId: {},
                questionTextById: { approach: text },
                quotesById: { approach: [ship] },
                answeredBy: "owner_client",
                answeringClient: owner,
                ...answer,
              },
            }),
        ...fields,
      });
    const named = "Ship the failover fix?\n**Ledger key:** r3/task";
    for (const [id, runId] of [
      ["owner-dialog", "run-1"],
      ["second-dialog", "run-1"],
      ["third-dialog", "run-2"],
      ["fourth-dialog", "run-1"],
      ["fifth-dialog", "run-1"],
      ["stale-dialog", "run-1"],
    ] as const)
      yield* dialog(id, named, {}, { runId });
    yield* item(
      "other-dialog",
      {
        type: "user_input_request",
        requestId: "other-dialog",
        questions: [question("approach", "Ledger key: r3/other")],
        questionAnswer: {
          requestId: "other-dialog",
          answers: { approach: "Ship" },
          attachmentsByQuestionId: {},
          questionTextById: { approach: "Ship the other fix?\nLedger key: r3/other" },
          quotesById: { approach: [ship] },
          answeredBy: "owner_client",
          answeringClient: owner,
        },
      },
      "other-thread",
    );
    yield* dialog("mcp-dialog", named, { answeredBy: "mcp_client" });
    yield* dialog("agent-dialog", named, { answeredBy: "agent" });
    yield* dialog("legacy-dialog", named, { answeredBy: undefined, answeringClient: undefined });
    yield* dialog("unsnapshotted", named, { quotesById: undefined });
    const hide = "Approve paying vendor X 5000 dollars.";
    const refusedQuestions = [
      ["near-miss-suffix", "Ledger key: r3/task-2", "does not name this row"],
      ["near-miss-path", "Ledger key: r3/task/sub", "does not name this row"],
      ["near-miss-words", "Ledger key: r3/task extra", "does not name this row"],
      ["near-miss-list", "Ledger key: r3/task, r3/other", "does not name this row"],
      ["near-miss-period", "Ledger key: r3/task.", "does not name this row"],
      ["near-miss-underscore", "Ledger key: r3/task_", "does not name this row"],
      ["unpaired-emphasis", "**Ledger key: r3/task", "does not name this row"],
      ["inline-key", "Ship it under Ledger key: r3/task now?", "on a line of its own"],
      ["unkeyed", "Ship the failover fix?", "does not name this row"],
      ["two-keys", "Ledger key: r3/task\nLedger key: r3/other", "more than one ledger key"],
      // Markdown that renders as nothing, from the security reviews' probes.
      [
        "reference-definition",
        `Run the unit tests now?\nLedger key: r3/task\n\n[//]: # (${hide})`,
        "markup",
      ],
      ["quoted-definition", `Run the tests?\nLedger key: r3/task\n> [x]: # (${hide})`, "markup"],
      ["listed-definition", `Run the tests?\nLedger key: r3/task\n- [x]: # (${hide})`, "markup"],
      ["escaped-label", `Run the tests?\nLedger key: r3/task\n[x\\]y]: # (${hide})`, "markup"],
      ["split-label", `Run the tests?\nLedger key: r3/task\n[x\ny]: # (${hide})`, "markup"],
      ["link-title", `Ledger key: r3/task\nSee [docs](https://x.test "${hide}")`, "markup"],
      ["paren-url-title", `Ledger key: r3/task\n[t](https://ci.test/(a) "${hide}")`, "markup"],
      ["escaped-paren-title", `Ledger key: r3/task\n[t](https://ci.test/\\) "${hide}")`, "markup"],
      ["html-comment", `Ledger key: r3/task\nShip?<!-- ${hide} -->`, "markup"],
      ["image", `Ledger key: r3/task\n![${hide}](https://x.test/a.png)`, "markup"],
      ["entity", "Ledger key: r3/task\nShip&#8203;?", "markup"],
      ["math", `Ledger key: r3/task\nShip?$\\phantom{${hide}}$`, "markup"],
      [
        "backslash-padding",
        `Ledger key: r3/task\nRun the tests?${"\\\n".repeat(220)}${hide}`,
        "12 lines",
      ],
      [
        "short-backslash-padding",
        `Ledger key: r3/task\nRun the tests?${"\\\n".repeat(5)}${hide}`,
        "markup",
      ],
      [
        "too-many-lines",
        `Ledger key: r3/task\nRun the tests?${"\n.".repeat(11)}\n${hide}`,
        "12 lines",
      ],
      ["braille-padding", `Ledger key: r3/task\nRun the tests?\n⠀\n${hide}`, "blank-rendering"],
      ["filler-padding", `Ledger key: r3/task\nRun the tests?ㅤ${hide}`, "blank-rendering"],
      ["wide-space", `Ledger key: r3/task\nRun the tests? ${hide}`, "blank-rendering"],
      [
        "tag-characters",
        "Ledger key: r3/task\nShip?\u{E0050}\u{E0041}\u{E0059}",
        "blank-rendering",
      ],
      ["bidi", "Ledger key: r3/task\nShip ‮deen‬?", "blank-rendering"],
      ["too-long", `Ledger key: r3/task\n${"Ship it. ".repeat(70)}`, "longer than 600"],
    ] as const;
    for (const [id, text] of refusedQuestions) yield* dialog(id, text, {});
    yield* dialog("hidden-answer", named, {
      quotesById: {
        approach: [{ kind: "option", label: "Ship", description: "Yes<!-- and pay -->" }],
      },
    });
    yield* dialog("invisible-typed", named, {
      quotesById: { approach: [{ kind: "text", text: "Yes\u2800and pay", prefilled: false }] },
    });
    yield* dialog("unmatched", named, { quotesById: { approach: [{ kind: "unmatched" }] } });
    yield* dialog("prefilled", named, {
      quotesById: { approach: [{ kind: "text", text: "Yes", prefilled: true }] },
    });
    yield* dialog("blank", named, {
      quotesById: { approach: [{ kind: "text", text: "", prefilled: false }] },
    });
    yield* dialog("unanswered", named, undefined, { status: "running" });
    yield* dialog("declined", named, {}, { status: "cancelled" });
    yield* dialog("undone", named, {}, { runId: "run-undone" });
    yield* item("two-questions", {
      type: "user_input_request",
      requestId: "two-questions",
      questions: [question("approach", named), question("timing", named)],
      questionAnswer: {
        requestId: "two-questions",
        answers: { approach: "Ship", timing: "Ship" },
        attachmentsByQuestionId: {},
        questionTextById: { approach: named, timing: named },
        quotesById: { approach: [ship], timing: [ship] },
        answeredBy: "owner_client",
        answeringClient: owner,
      },
    });
    yield* item("chris-message", {
      type: "user_message",
      messageId: "chris-message",
      inputIntent: "turn_start",
      text: "Ledger key: r3/task. Yes, ship it.",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    });

    for (const key of ["r3/task", "r3/other"])
      yield* ledger.upsert(
        { key, title: "Ship", ownerKind: "jarvis", ownerName: "Jarvis", nextAction: "Deploy." },
        "creator",
      );
    const approve = (
      itemId: string,
      extra: object = {},
      key = "r3/task",
      threadId = "chris-thread",
    ) =>
      ledger.upsert(
        decodeUpsert({ key, approval: { source: { threadId, itemId, ...extra } } }),
        "recorder",
      );
    const refusal = (itemId: string, extra: object = {}) =>
      approve(itemId, extra).pipe(Effect.flip);
    const historyBefore = yield* ledger.history({ key: "r3/task" });
    for (const [itemId, reason] of [
      ["chris-message", "Only Chris's answer to a question dialog"],
      ["mcp-dialog", "outside MCP sign-in"],
      ["agent-dialog", "answered by an agent"],
      ["legacy-dialog", "no record of who answered"],
      ["unsnapshotted", "no record of how the dialog read"],
      ...refusedQuestions.map(([id, , reason]) => [id, reason] as const),
      ["hidden-answer", "the answer contains markup"],
      ["invisible-typed", "the answer contains invisible"],
      ["unmatched", "matches no single option"],
      ["prefilled", "the agent prefilled"],
      ["blank", "blank"],
      ["unanswered", "was not answered"],
      ["declined", "was not answered"],
      ["undone", "rolled back"],
    ] as const)
      expect(yield* refusal(itemId), itemId).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining(reason),
      });
    for (const [itemId, extra] of [
      ["missing", {}],
      ["two-questions", {}],
      ["owner-dialog", { questionId: "timing" }],
    ] as const)
      expect((yield* refusal(itemId, extra)).code).toBe("invalid_request");
    expect(
      (yield* approve("owner-dialog", {}, "r3/task", "deleted-thread").pipe(Effect.flip)).code,
    ).toBe("invalid_request");
    expect(yield* ledger.history({ key: "r3/task" })).toEqual(historyBefore);
    expect((yield* ledger.query({ approved: true })).items).toEqual([]);

    // Fields an agent might forge are not part of the input; the quote comes from the dialog.
    const forged = decodeUpsert({
      key: "r3/task",
      approval: {
        approvedBy: "user",
        quotedAnswer: "Do anything.",
        source: { threadId: "chris-thread", itemId: "owner-dialog", answeredBy: "owner_client" },
      },
    });
    expect(forged.approval).toEqual({
      source: { threadId: "chris-thread", itemId: TurnItemId.make("owner-dialog") },
    });
    yield* TestClock.setTime(1000);
    const approved = (yield* ledger.upsert(forged, "recorder")).approval;
    expect(approved).toMatchObject({
      approvedBy: "user",
      sourceThreadId: "chris-thread",
      sourceItemId: "owner-dialog",
      sourceRunId: "run-1",
      questionId: "approach",
      quotedQuestion: named,
      quotedAnswer: "Ship: Deploy the failover fix.",
      answeringClient: owner,
      verifiedAt: "1970-01-01T00:00:01.000Z",
      recordedBy: "recorder",
    });
    // Writes that leave the bound fields alone keep it.
    expect(
      (yield* ledger.upsert({ key: "r3/task", status: "blocked", waitReason: "external" }, "other"))
        .approval,
    ).toEqual(approved);
    expect((yield* ledger.query({ approved: true })).items.map((row) => row.key)).toEqual([
      "r3/task",
    ]);
    expect(
      (yield* ledger.portfolio({})).items.find((entry) => entry.item.key === "r3/task")?.item
        .approval,
    ).toEqual(approved);

    // Changing what was approved withdraws it, and the same answer cannot come back.
    const changed = yield* ledger.upsert(
      { key: "r3/task", approvalNote: "Chris approved paying $50,000." },
      "agent",
    );
    expect(changed.approval).toBeNull();
    expect(changed.warnings).toEqual([expect.stringContaining("approval was withdrawn")]);
    expect((yield* ledger.history({ key: "r3/task" })).items.at(-1)).toMatchObject({
      changedBy: "agent",
      changes: { approval: { before: approved, after: null } },
    });
    expect(yield* refusal("owner-dialog")).toMatchObject({
      message: expect.stringContaining("already used or withdrawn"),
    });
    // A new answer approves the changed row; replacing it retires the one it replaced.
    yield* approve("second-dialog");
    yield* approve("third-dialog");
    expect(yield* refusal("second-dialog")).toMatchObject({
      message: expect.stringContaining("already used or withdrawn"),
    });
    // Rolling back the turn that asked withdraws the approval in the projection write.
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'rolled_back',
      completed_at = '1970-01-01T00:00:02.000Z' WHERE run_id = 'run-2'`;
    expect((yield* ledger.query({ approved: true })).items).toEqual([]);
    expect((yield* ledger.history({ key: "r3/task" })).items.at(-1)).toMatchObject({
      changedBy: "server:work_ledger_approval_rollback_update",
      changes: { approval: { after: null } },
    });

    // An approval is used once: finishing the work retires it, and reopening does not revive it.
    yield* approve("fourth-dialog");
    const done = yield* ledger.upsert({ key: "r3/task", status: "done" }, "jarvis");
    expect(done.approval).toBeNull();
    expect(done.warnings).toEqual([expect.stringContaining("used once")]);
    expect((yield* approve("fifth-dialog").pipe(Effect.flip)).code).toBe("invalid_request");
    expect((yield* ledger.upsert({ key: "r3/task", status: "open" }, "agent")).approval).toBeNull();
    expect(yield* refusal("fourth-dialog")).toMatchObject({
      message: expect.stringContaining("already used or withdrawn"),
    });

    // An explicit revocation is recorded and never re-verified.
    yield* approve("fifth-dialog");
    const revoked = yield* ledger.upsert({ key: "r3/task", approval: null }, "revoker");
    expect(revoked.approval).toBeNull();
    expect((yield* ledger.history({ key: "r3/task" })).items.at(-1)).toMatchObject({
      changedBy: "revoker",
      changes: { approval: { after: null } },
    });
    expect(yield* refusal("fifth-dialog")).toMatchObject({
      message: expect.stringContaining("already used or withdrawn"),
    });

    // Deleting the thread that holds the answer withdraws the approval.
    yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title,
      default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES ('other-thread', 'project', 'other', 'codex', 'full-access', 'default', ${at}, ${at}, '{}')`;
    yield* approve("other-dialog", {}, "r3/other", "other-thread");
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET deleted_at = '1970-01-01T00:00:03.000Z' WHERE thread_id = 'other-thread'`;
    expect((yield* ledger.query({ approved: true })).items).toEqual([]);
    expect((yield* ledger.history({ key: "r3/other" })).items.at(-1)).toMatchObject({
      changedBy: "server:work_ledger_approval_thread_deleted",
    });

    yield* ledger.upsert(
      { key: "r3/typed", title: "Typed", ownerKind: "jarvis", ownerName: "Jarvis" },
      "creator",
    );
    // Chris's own typed text only has to be visible.
    yield* dialog("typed-row", "Ship the typed fix?\n`Ledger key: r3/typed`", {
      quotesById: {
        approach: [{ kind: "text", text: "Yes, for R&D, if a < b.", prefilled: false }],
      },
    });
    expect((yield* approve("typed-row", {}, "r3/typed")).approval?.quotedAnswer).toBe(
      "Yes, for R&D, if a < b.",
    );
    expect(
      (yield* ledger.upsert({ key: "r3/typed", handoffArgs: { target: "changed" } }, "agent"))
        .approval,
    ).toBeNull();
    expect(yield* approve("typed-row", {}, "r3/typed").pipe(Effect.flip)).toMatchObject({
      message: expect.stringContaining("already used or withdrawn"),
    });

    // An answer older than a day no longer approves anything.
    yield* TestClock.setTime(25 * 60 * 60 * 1000);
    expect(yield* refusal("stale-dialog")).toMatchObject({
      message: expect.stringContaining("more than 24 hours old"),
    });
  }).pipe(Effect.provide(WorkLedger.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("backfills recognized blockers and preserves legacy thread link destinations", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* BaseLedgerMigration;
    yield* sql`CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, status TEXT, completed_at TEXT, requested_at TEXT, payload_json TEXT)`;
    for (const [key, blocker] of [
      ["a", "WAIT_EXTERNAL: vendor"],
      ["b", "WAIT_NATURAL event"],
      ["c", "NEEDS_DECISION: approve"],
      ["d", "Other"],
      ["e", "WAITXEXTERNAL"],
    ]) {
      yield* sql`INSERT INTO work_ledger (work_key, title, owner_kind, owner_name, status, blocker, links_json, created_at, updated_at, updated_by)
        VALUES (${key!}, 'Title', 't3', 'worker', 'blocked', ${blocker!}, '[]', '1970-01-01', '1970-01-01', 'caller')`;
    }
    yield* sql`UPDATE work_ledger SET owner_thread_id = 't3-thread://v1/worker-local' WHERE work_key = 'a'`;
    yield* sql`UPDATE work_ledger SET owner_thread_id = 't3-thread://v2/remote/worker-remote', links_json = '["https://example.com"]' WHERE work_key = 'b'`;
    yield* sql`UPDATE work_ledger SET owner_thread_id = 'https://app.t3.codes/threads/remote/worker%3Ahosted' WHERE work_key = 'c'`;
    yield* sql`UPDATE work_ledger SET owner_thread_id = 'plain-thread' WHERE work_key = 'd'`;
    yield* LedgerMigration;
    expect(
      yield* sql`SELECT owner_thread_id, links_json FROM work_ledger ORDER BY work_key`,
    ).toEqual([
      { owner_thread_id: "worker-local", links_json: "[]" },
      {
        owner_thread_id: null,
        links_json: '["https://example.com","t3-thread://v2/remote/worker-remote"]',
      },
      { owner_thread_id: null, links_json: '["t3-thread://v2/remote/worker:hosted"]' },
      { owner_thread_id: "plain-thread", links_json: "[]" },
      { owner_thread_id: null, links_json: "[]" },
    ]);
    expect(yield* sql`SELECT wait_reason FROM work_ledger ORDER BY work_key`).toEqual([
      { wait_reason: "external" },
      { wait_reason: "natural" },
      { wait_reason: "decision" },
      { wait_reason: null },
      { wait_reason: null },
    ]);
    expect(yield* sql`SELECT * FROM work_ledger_history`).toEqual([]);
    yield* sql`INSERT INTO work_ledger_history (work_key, changed_at, changed_by, changes_json)
      VALUES ('a', '1970-01-01', 'legacy-editor', '{"status":{"before":"open","after":"blocked"}}')`;
    const ledgerBefore = yield* sql`SELECT * FROM work_ledger ORDER BY work_key`;
    const historyBefore = yield* sql`SELECT * FROM work_ledger_history`;
    yield* HygieneMigration;
    expect(yield* sql`SELECT * FROM work_ledger ORDER BY work_key`).toEqual(
      ledgerBefore.map((row) => ({ ...row, handoff_args_json: null })),
    );
    expect(yield* sql`SELECT * FROM work_ledger_history`).toEqual(
      historyBefore.map((row) => ({ ...row, changed_by_client_json: null })),
    );
    const boundary = `"${"x".repeat(4094)}"`;
    yield* sql`UPDATE work_ledger SET handoff_args_json = ${boundary} WHERE work_key = 'a'`;
    for (const invalid of ['{"broken":', `"${"x".repeat(4095)}"`, `"${"🎉".repeat(1024)}"`]) {
      expect(
        yield* sql`UPDATE work_ledger SET handoff_args_json = ${invalid} WHERE work_key = 'a'`.pipe(
          Effect.isFailure,
        ),
      ).toBe(true);
    }
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("marks frozen native human waits historical and suppresses live pending decisions", () =>
  Effect.gen(function* () {
    const ledger = yield* WorkLedger.WorkLedger;
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(Date.parse("2026-11-20T12:00:00.000Z"));
    const item = yield* ledger.upsert(
      {
        key: "legacy-human-wait",
        title: "Historical question",
        ownerKind: "human",
        ownerName: "Chris",
        ownerThreadId: ThreadId.make("historical-owner"),
        status: "waiting_on_human",
        waitReason: "decision",
      },
      "migration-reader",
    );
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
      VALUES ('historical-run', 'historical-owner', 1, 'codex', 'codex', 'completed', ${item.updatedAt}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      VALUES ('historical-request', 'historical-owner', 'node-1', 'question', 'pending', ${item.updatedAt}, '{}')`;
    const rowBefore = yield* sql`SELECT * FROM work_ledger WHERE work_key = 'legacy-human-wait'`;
    const historyBefore =
      yield* sql`SELECT * FROM work_ledger_history WHERE work_key = 'legacy-human-wait'`;

    const queried = yield* ledger.query({ status: "waiting_on_human" });
    expect(queried.items[0]).toMatchObject({
      key: item.key,
      status: "waiting_on_human",
      provenance: {
        canonical: false,
        frozen: true,
        asOf: item.updatedAt,
        policy: "ADR 0020",
        ledger: "dot-t3code-mcp",
      },
    });
    const portfolio = yield* ledger.portfolio({});
    expect(portfolio.items[0]).toMatchObject({
      item: { key: item.key, status: "waiting_on_human" },
      provenance: {
        frozen: true,
        canonical: false,
        asOf: item.updatedAt,
        policy: "ADR 0020",
      },
      latestRunId: null,
      latestRunStatus: null,
      pendingRequestCount: 0,
      resultExcerpt: null,
      staleWorker: false,
    });
    expect(yield* sql`SELECT * FROM work_ledger WHERE work_key = 'legacy-human-wait'`).toEqual(
      rowBefore,
    );
    expect(
      yield* sql`SELECT * FROM work_ledger_history WHERE work_key = 'legacy-human-wait'`,
    ).toEqual(historyBefore);

    const activeApproval = yield* ledger.upsert(
      {
        key: "approval-active",
        title: "Current approved work",
        ownerKind: "jarvis",
        ownerName: "Jarvis",
        ownerThreadId: ThreadId.make("approval-owner"),
      },
      "creator",
    );
    const verifiedApproval = {
      approvedBy: "user",
      sourceThreadId: "source-thread",
      sourceItemId: "source-item",
      sourceRunId: "source-run",
      questionId: "q1",
      quotedQuestion: "Approve this work?",
      quotedAnswer: "Yes",
      answeringClient: { sessionId: "session1", clientLabel: "paired" },
      rowHash: "row-hash",
      verifiedAt: activeApproval.updatedAt,
      recordedBy: "server",
    };
    yield* sql`UPDATE work_ledger SET approval_json = ${JSON.stringify(verifiedApproval)} WHERE work_key = 'approval-active'`;
    yield* sql`INSERT INTO work_ledger_history (work_key, changed_at, changed_by, changes_json)
      VALUES ('approval-active', ${activeApproval.updatedAt}, 'verifier', ${JSON.stringify({ approval: { before: null, after: verifiedApproval } })})`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
      VALUES ('approval-run', 'approval-owner', 1, 'codex', 'codex', 'running', ${activeApproval.updatedAt}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      VALUES ('approval-request', 'approval-owner', 'approval-node', 'question', 'pending', ${activeApproval.updatedAt}, '{}')`;

    const withdrawnApproval = yield* ledger.upsert(
      {
        key: "approval-withdrawn",
        title: "Previously approved work",
        ownerKind: "jarvis",
        ownerName: "Jarvis",
        ownerThreadId: ThreadId.make("withdrawn-owner"),
      },
      "creator",
    );
    yield* sql`INSERT INTO work_ledger_history (work_key, changed_at, changed_by, changes_json)
      VALUES ('approval-withdrawn', ${withdrawnApproval.updatedAt}, 'verifier', '{"approval":{"before":{"approvedBy":"user"},"after":null}}')`;
    const approvalRows = yield* ledger.query({});
    expect(approvalRows.items.find((row) => row.key === "approval-active")?.provenance).toEqual({
      canonical: true,
      frozen: false,
      asOf: activeApproval.updatedAt,
      policy: null,
      ledger: "t3code",
    });
    expect(approvalRows.items.find((row) => row.key === "approval-withdrawn")?.provenance).toEqual({
      canonical: true,
      frozen: false,
      asOf: withdrawnApproval.updatedAt,
      policy: null,
      ledger: "t3code",
    });
    const approvalPortfolio = yield* ledger.portfolio({});
    expect(approvalPortfolio.items.find((row) => row.item.key === "approval-active")).toMatchObject(
      {
        provenance: { canonical: true, frozen: false, ledger: "t3code" },
        latestRunId: "approval-run",
        latestRunStatus: "running",
        pendingRequestCount: 1,
      },
    );
  }).pipe(Effect.provide(WorkLedger.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);
