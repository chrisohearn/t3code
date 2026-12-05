import { assert, describe, it } from "@effect/vitest";
import {
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  isRunningDatabaseMigrations,
} from "@t3tools/shared/databaseMigrationLog";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { FORK_MIGRATIONS_TABLE, forkMigrationManifest, legacyForkRows } from "./ForkMigrations.ts";
import McpEvents from "./ForkMigrations/001_McpEvents.ts";
import McpBridgeStatus from "./ForkMigrations/004_McpBridgeStatus.ts";
import McpSubscriptionRenewal from "./ForkMigrations/006_McpSubscriptionRenewal.ts";
import { hasPendingMigrations, migrationManifest, runMigrations } from "./Migrations.ts";

// The last upstream id before fork builds started taking upstream's ids for fork migrations.
const LAST_SHARED_ID = 80;

const upstreamHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const forkHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
    readonly created_at: string;
  }>`SELECT migration_id, name, created_at FROM ${sql(FORK_MIGRATIONS_TABLE)} ORDER BY migration_id`;
  return rows.map((row) => [row.migration_id, row.name, row.created_at] as const);
});

// The history `0.1.9-preview.20261111.9` left on the live database: upstream through 80, then the
// fork's McpEvents at 81, the id upstream later gave ProjectionMessageSearchText.
const seedLegacyForkDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: LAST_SHARED_ID });
  yield* McpEvents;
  yield* sql`
    INSERT INTO effect_sql_migrations (migration_id, name, created_at)
    VALUES (81, 'McpEvents', '2026-11-10 10:32:04')
  `;
});

const pendingUpstream = migrationManifest.filter(([id]) => id > LAST_SHARED_ID);

describe("fork migrations", () => {
  it("registers unique fork ids in strictly increasing order", () => {
    const ids = forkMigrationManifest.map(([id]) => id);
    assert.deepEqual(
      ids,
      [...new Set(ids)].toSorted((a, b) => a - b),
    );
  });

  it.effect("backfills legacy subscription lifetimes without altering secrets or cursors", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: migrationManifest.at(-1)![0] });
      yield* McpEvents;
      yield* McpBridgeStatus;
      yield* sql`INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES ('legacy', 'mcp-client', '[]', 'bearer-access-token', '2026-11-12', '2026-12-12')`;
      yield* sql`INSERT INTO mcp_event_subscriptions
        (id, principal, name, thread_id, callback_url, source_url, secret, previous_secret,
         rotation_until, expires_at, active, scan_cursor, ack_cursor)
        VALUES ('short', 'legacy', 'thread.run.result', 'thread:legacy', 'https://example.com/events',
         'https://example.com', 'current', 'previous', 300000, 125000, 1, 5, 3),
         ('untracked', 'legacy', 'thread.blocker', 'thread:legacy', 'https://example.com/events',
         'https://example.com', 'current', NULL, 0, 86400000, 1, 5, 3)`;
      yield* sql`INSERT INTO mcp_event_subscription_activity VALUES ('short', 5000)`;
      const before = yield* sql`SELECT * FROM mcp_event_subscriptions ORDER BY id`;
      yield* McpSubscriptionRenewal;
      assert.deepStrictEqual(yield* sql`SELECT * FROM mcp_event_subscriptions ORDER BY id`, before);
      assert.deepStrictEqual(
        yield* sql`SELECT subscription_id, refreshed_at, renewal_ttl_ms
        FROM mcp_event_subscription_activity ORDER BY subscription_id`,
        [
          { subscription_id: "short", refreshed_at: 5000, renewal_ttl_ms: 120000 },
          { subscription_id: "untracked", refreshed_at: 0, renewal_ttl_ms: 86400000 },
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(["pending migrations", "legacy history repair"] as const)(
    "record in their own table and finish %s",
    (pendingWork) => {
      const messages: unknown[] = [];
      const logger = Logger.make(({ message }) => messages.push(message));

      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const latestUpstreamId = migrationManifest.at(-1)![0];
        yield* runMigrations({ toMigrationInclusive: latestUpstreamId });
        if (pendingWork === "legacy history repair") {
          yield* runMigrations();
          yield* sql`
            INSERT INTO effect_sql_migrations (migration_id, name)
            VALUES (${latestUpstreamId + 1}, ${forkMigrationManifest[0]![1]})
          `;
        }
        assert.isTrue(yield* hasPendingMigrations());
        assert.deepStrictEqual(
          yield* runMigrations().pipe(
            Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          ),
          [],
        );
        const output = messages.map(String).join("\n");
        assert.include(output, DATABASE_MIGRATIONS_STARTED_MESSAGE);
        assert.isFalse(isRunningDatabaseMigrations(output), output);
        assert.isFalse(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* upstreamHistory, migrationManifest);
        assert.deepStrictEqual(
          (yield* forkHistory).map(([id, name]) => [id, name] as const),
          forkMigrationManifest,
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));
    },
  );

  it.effect("move off upstream ids so upstream's migrations there run, once", () =>
    Effect.gen(function* () {
      yield* seedLegacyForkDatabase;

      assert.isTrue(yield* hasPendingMigrations());
      // McpEvents is not run again: its CREATE TABLE would fail on the existing tables.
      assert.deepStrictEqual(yield* runMigrations(), pendingUpstream);
      assert.deepStrictEqual(yield* upstreamHistory, migrationManifest);
      assert.deepStrictEqual((yield* forkHistory)[0], [1, "McpEvents", "2026-11-10 10:32:04"]);
      assert.deepStrictEqual(
        (yield* forkHistory).map(([id, name]) => [id, name] as const),
        forkMigrationManifest,
      );

      const before = [yield* upstreamHistory, yield* forkHistory];
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual([yield* upstreamHistory, yield* forkHistory], before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades fork migration 1 while preserving existing event subscriptions", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: migrationManifest.at(-1)![0] });
      yield* McpEvents;
      yield* sql`CREATE TABLE t3_fork_migrations (
        migration_id integer PRIMARY KEY NOT NULL,
        created_at datetime NOT NULL DEFAULT current_timestamp,
        name VARCHAR(255) NOT NULL
      )`;
      yield* sql`INSERT INTO t3_fork_migrations (migration_id, name, created_at)
        VALUES (1, 'McpEvents', '2026-11-12 04:10:00')`;
      yield* sql`INSERT INTO auth_sessions
        (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES ('fork-upgrade', 'test', '[]', 'test', '2026-11-12', '2026-11-13')`;
      yield* sql`INSERT INTO mcp_event_subscriptions
        (id, principal, name, thread_id, callback_url, source_url, secret, rotation_until,
         expires_at, active, scan_cursor, ack_cursor)
        VALUES ('preserved', 'fork-upgrade', 'thread.run.result', 'thread:test',
          'https://example.com/events', 'https://example.com', 'test-secret', 0, 100, 1, 5, 3)`;
      yield* sql`INSERT INTO mcp_event_subscriptions
        SELECT 'copy', principal, name, 'thread-copy', callback_url, source_url, secret, previous_secret,
          rotation_until, expires_at, active, scan_cursor, ack_cursor, truncated
        FROM mcp_event_subscriptions WHERE id = 'preserved'`;
      const subscriptions = yield* sql`SELECT * FROM mcp_event_subscriptions`;
      const sessions = yield* sql`SELECT * FROM auth_sessions`;
      assert.isTrue(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(
        (yield* forkHistory).map(([id, name]) => [id, name] as const),
        forkMigrationManifest,
      );
      assert.equal((yield* forkHistory)[0]?.[2], "2026-11-12 04:10:00");
      assert.deepStrictEqual(yield* upstreamHistory, migrationManifest);
      assert.deepStrictEqual(yield* sql`SELECT * FROM mcp_event_subscriptions`, subscriptions);
      assert.deepStrictEqual(yield* sql`SELECT * FROM auth_sessions`, sessions);
      yield* sql`SELECT * FROM work_ledger`;
      assert.deepStrictEqual(
        yield* sql`SELECT subscription_id, notify_derived FROM mcp_event_subscription_routing ORDER BY created_order`,
        [
          { subscription_id: "preserved", notify_derived: 0 },
          { subscription_id: "copy", notify_derived: 1 },
        ],
      );
      yield* sql`SELECT * FROM mcp_client_threads`;
      yield* sql`SELECT * FROM mcp_bridge_status`;
      yield* sql`SELECT * FROM mcp_request_log`;
      assert.deepStrictEqual(
        yield* sql`SELECT renewal_ttl_ms FROM mcp_event_subscription_activity WHERE subscription_id = 'preserved'`,
        [{ renewal_ttl_ms: 86_400_000 }],
      );
      const before = yield* forkHistory;
      assert.isFalse(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* forkHistory, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("leave the history untouched when a moved row would clash", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLegacyForkDatabase;
      yield* sql`
        CREATE TABLE ${sql(FORK_MIGRATIONS_TABLE)} (
          migration_id integer PRIMARY KEY NOT NULL,
          created_at datetime NOT NULL DEFAULT current_timestamp,
          name VARCHAR(255) NOT NULL
        )
      `;
      yield* sql`INSERT INTO ${sql(FORK_MIGRATIONS_TABLE)} (migration_id, name) VALUES (1, 'Other')`;
      const before = yield* upstreamHistory;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "81_McpEvents");
      assert.deepStrictEqual(yield* upstreamHistory, before);
      assert.deepStrictEqual(
        (yield* forkHistory).map(([id, name]) => [id, name] as const),
        [[1, "Other"]],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("reject a gap below the recorded fork head even with nothing pending", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const changesBefore = yield* sql<{
        readonly changes: number;
      }>`SELECT total_changes() AS changes`;
      const before = [yield* upstreamHistory, yield* forkHistory];
      assert.isFalse(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(
        yield* sql<{ readonly changes: number }>`SELECT total_changes() AS changes`,
        changesBefore,
      );
      assert.deepStrictEqual([yield* upstreamHistory, yield* forkHistory], before);

      const [gapId, gapName] = forkMigrationManifest.at(-2)!;
      yield* sql`DELETE FROM ${sql(FORK_MIGRATIONS_TABLE)} WHERE migration_id = ${gapId}`;
      const gapped = [yield* upstreamHistory, yield* forkHistory];
      assert.isFalse(yield* hasPendingMigrations());

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), `${gapId}_${gapName} (recorded: nothing)`);
      assert.deepStrictEqual([yield* upstreamHistory, yield* forkHistory], gapped);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("reject a gapped fork history before applying pending upstream migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const latestUpstreamId = migrationManifest.at(-1)![0];
      yield* runMigrations({ toMigrationInclusive: latestUpstreamId - 1 });
      yield* sql`
        CREATE TABLE ${sql(FORK_MIGRATIONS_TABLE)} (
          migration_id integer PRIMARY KEY NOT NULL,
          created_at datetime NOT NULL DEFAULT current_timestamp,
          name VARCHAR(255) NOT NULL
        )
      `;
      const [gapId, gapName] = forkMigrationManifest.at(-2)!;
      for (const [id, name] of forkMigrationManifest.filter(([id]) => id !== gapId)) {
        yield* sql`INSERT INTO ${sql(FORK_MIGRATIONS_TABLE)} (migration_id, name) VALUES (${id}, ${name})`;
      }
      const before = yield* upstreamHistory;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), `${gapId}_${gapName} (recorded: nothing)`);
      assert.deepStrictEqual(yield* upstreamHistory, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it("leave rows alone where upstream has the same migration", () => {
    const [id, name] = forkMigrationManifest[0]!;
    assert.deepStrictEqual(legacyForkRows([{ id: 500, name }], [[500, name]]), []);
    assert.deepStrictEqual(legacyForkRows([{ id: 500, name }], [[500, "Upstream"]]), [
      { id: 500, name },
    ]);
    assert.deepStrictEqual(legacyForkRows([{ id, name: "Upstream" }], []), []);
  });
});

it.effect("registers every fork migration file", () =>
  Effect.gen(function* () {
    const ids = forkMigrationManifest.map(([id]) => id);
    assert.deepStrictEqual(
      ids,
      ids.map((_, index) => index + 1),
    );
    assert.deepStrictEqual(
      ids,
      [...new Set(ids)].toSorted((a, b) => a - b),
    );
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "ForkMigrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      forkMigrationManifest,
    );
    for (const [, name] of forkMigrationManifest) {
      assert.notInclude(
        migrationManifest.map(([, upstreamName]) => upstreamName),
        name,
        `fork migration ${name} shares a name with an upstream migration`,
      );
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
