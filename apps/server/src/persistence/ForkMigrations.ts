import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import ForkMigration0001 from "./ForkMigrations/001_McpEvents.ts";
import ForkMigration0002 from "./ForkMigrations/002_WorkLedger.ts";
import ForkMigration0003 from "./ForkMigrations/003_McpClientThreads.ts";
import ForkMigration0004 from "./ForkMigrations/004_McpBridgeStatus.ts";
import ForkMigration0005 from "./ForkMigrations/005_McpOAuthRenewal.ts";
import ForkMigration0006 from "./ForkMigrations/006_McpSubscriptionRenewal.ts";
import ForkMigration0007 from "./ForkMigrations/007_McpRequestLog.ts";
import ForkMigration0008 from "./ForkMigrations/008_McpApprovalAnswers.ts";
import ForkMigration0009 from "./ForkMigrations/009_McpInboxRelay.ts";
import ForkMigration0010 from "./ForkMigrations/010_WorkLedgerPortfolio.ts";
import ForkMigration0011 from "./ForkMigrations/011_ForkRunExclusions.ts";
import ForkMigration0012 from "./ForkMigrations/012_WorkLedgerApproval.ts";
import ForkMigration0013 from "./ForkMigrations/013_WorkLedgerHygiene.ts";
import ForkMigration0014 from "./ForkMigrations/014_McpRequestLogConnection.ts";
import ForkMigration0015 from "./ForkMigrations/015_ScheduledRunHistoryIndex.ts";
import ForkMigration0016 from "./ForkMigrations/016_ThreadRolesAndPresets.ts";
import ForkMigration0017 from "./ForkMigrations/017_ApprovalAutoReview.ts";
import ForkMigration0018 from "./ForkMigrations/018_ProjectSettingsSyncOutbox.ts";
import ForkMigration0019 from "./ForkMigrations/019_ScheduledTaskRequiredOutput.ts";
import ForkMigration0021 from "./ForkMigrations/021_ScheduledTaskStartupVerification.ts";
// Fork-only migrations, recorded in their own table so upstream keeps every id in
// effect_sql_migrations. They run after all upstream migrations. Add new ones here, never in
// Migrations.ts, and never rename one: the repair below finds old rows by name. See FORK.md.
const forkMigrationEntries = [
  [1, "McpEvents", ForkMigration0001],
  [2, "WorkLedger", ForkMigration0002],
  [3, "McpClientThreads", ForkMigration0003],
  [4, "McpBridgeStatus", ForkMigration0004],
  [5, "McpOAuthRenewal", ForkMigration0005],
  [6, "McpSubscriptionRenewal", ForkMigration0006],
  [7, "McpRequestLog", ForkMigration0007],
  [8, "McpApprovalAnswers", ForkMigration0008],
  [9, "McpInboxRelay", ForkMigration0009],
  [10, "WorkLedgerPortfolio", ForkMigration0010],
  [11, "ForkRunExclusions", ForkMigration0011],
  [12, "WorkLedgerApproval", ForkMigration0012],
  [13, "WorkLedgerHygiene", ForkMigration0013],
  [14, "McpRequestLogConnection", ForkMigration0014],
  [15, "ScheduledRunHistoryIndex", ForkMigration0015],
  [16, "ThreadRolesAndPresets", ForkMigration0016],
  [17, "ApprovalAutoReview", ForkMigration0017],
  [18, "ProjectSettingsSyncOutbox", ForkMigration0018],
  [19, "ScheduledTaskRequiredOutput", ForkMigration0019],
  [21, "ScheduledTaskStartupVerification", ForkMigration0021],
] as const;

export const FORK_MIGRATIONS_TABLE = "t3_fork_migrations";

export const forkMigrationManifest = forkMigrationEntries.map(([id, name]) => [id, name] as const);

export const FORK_MIGRATION_HEAD = Math.max(0, ...forkMigrationManifest.map(([id]) => id));

const forkIdsByName = new Map<string, number>(
  forkMigrationManifest.map(([id, name]) => [name, id]),
);

interface RecordedMigration {
  readonly id: number;
  readonly name: string;
}

/**
 * Rows of `effect_sql_migrations` that a fork build wrote before fork migrations had their own
 * table: a fork migration's name at an id where upstream has a different migration or none.
 */
export function legacyForkRows(
  recorded: ReadonlyArray<RecordedMigration>,
  upstreamManifest: ReadonlyArray<readonly [number, string]>,
): ReadonlyArray<RecordedMigration> {
  const upstreamNames = new Map<number, string>(upstreamManifest);
  return recorded.filter(
    ({ id, name }) => forkIdsByName.has(name) && upstreamNames.get(id) !== name,
  );
}

/** Both histories as they will be once startup's repair has moved legacy fork rows. */
export function historyAfterForkRepair(
  recorded: ReadonlyArray<RecordedMigration>,
  forkRecorded: ReadonlyArray<RecordedMigration>,
  upstreamManifest: ReadonlyArray<readonly [number, string]>,
): {
  readonly upstream: ReadonlyArray<RecordedMigration>;
  readonly fork: ReadonlyArray<RecordedMigration>;
} {
  const legacy = legacyForkRows(recorded, upstreamManifest);
  const fork = new Map(forkRecorded.map(({ id, name }) => [id, name]));
  for (const { name } of legacy) {
    const id = forkIdsByName.get(name)!;
    if (!fork.has(id)) fork.set(id, name);
  }
  return {
    upstream: recorded.filter((row) => !legacy.includes(row)),
    fork: [...fork].map(([id, name]) => ({ id, name })).toSorted((a, b) => a.id - b.id),
  };
}

/** Fork-table history problems that would make the fork migrator skip a migration. */
export function forkHistoryProblems(recorded: ReadonlyArray<RecordedMigration>): Array<string> {
  const latest = Math.max(0, ...recorded.map(({ id }) => id));
  const names = new Map(recorded.map(({ id, name }) => [id, name]));
  return forkMigrationManifest.flatMap(([id, name]) => {
    if (id > latest) return [];
    const recordedName = names.get(id);
    return recordedName === name ? [] : [`${id}_${name} (recorded: ${recordedName ?? "nothing"})`];
  });
}

const tableExists = (sql: SqlClient.SqlClient, table: string) =>
  sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${table}
  `.pipe(Effect.map((rows) => rows.length > 0));

// Same shape the Effect migrator creates for SQLite, so it adopts this table as its own.
const createForkMigrationsTable = (sql: SqlClient.SqlClient) => sql`
  CREATE TABLE IF NOT EXISTS ${sql(FORK_MIGRATIONS_TABLE)} (
    migration_id integer PRIMARY KEY NOT NULL,
    created_at datetime NOT NULL DEFAULT current_timestamp,
    name VARCHAR(255) NOT NULL
  )
`;

/**
 * Moves fork migrations that older fork builds recorded in `effect_sql_migrations` (McpEvents at
 * 81, and so on) into the fork table, keeping their `created_at`. Upstream's migrations at those ids
 * then run, and the fork's are not run again. One transaction; a no-op once nothing is left to move.
 */
export const repairForkMigrationHistory = Effect.fn("repairForkMigrationHistory")(function* (
  upstreamManifest: ReadonlyArray<readonly [number, string]>,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      if (!(yield* tableExists(sql, "effect_sql_migrations"))) return [];
      const recorded = yield* sql<{
        readonly migration_id: number;
        readonly name: string;
        readonly created_at: string;
      }>`SELECT migration_id, name, created_at FROM effect_sql_migrations ORDER BY migration_id`;
      const legacy = legacyForkRows(
        recorded.map((row) => ({ id: row.migration_id, name: row.name })),
        upstreamManifest,
      );
      if (legacy.length === 0) return [];

      yield* createForkMigrationsTable(sql);
      const existing = new Map(
        (yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM ${sql(FORK_MIGRATIONS_TABLE)}
        `).map((row) => [row.migration_id, row.name]),
      );
      const moved: Array<readonly [from: number, to: number, name: string]> = [];
      for (const { id, name } of legacy) {
        const forkId = forkIdsByName.get(name)!;
        const recordedName = existing.get(forkId);
        if (recordedName !== undefined && recordedName !== name) {
          return yield* new Migrator.MigrationError({
            kind: "BadState",
            message: `Cannot move fork migration ${id}_${name} to ${FORK_MIGRATIONS_TABLE} id ${forkId}, which records ${recordedName}.`,
          });
        }
        if (recordedName === undefined) {
          const createdAt = recorded.find((row) => row.migration_id === id)!.created_at;
          yield* sql`
            INSERT INTO ${sql(FORK_MIGRATIONS_TABLE)} (migration_id, name, created_at)
            VALUES (${forkId}, ${name}, ${createdAt})
          `;
          existing.set(forkId, name);
        }
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${id} AND name = ${name}`;
        moved.push([id, forkId, name]);
      }
      return moved;
    }),
  );
});

const readForkHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* tableExists(sql, FORK_MIGRATIONS_TABLE))) return [];
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM ${sql(FORK_MIGRATIONS_TABLE)} ORDER BY migration_id
  `;
  return rows.map((row) => ({ id: row.migration_id, name: row.name }));
});

const runForkMigrator = Migrator.make({});

/** Fails when the fork-table history would make the fork migrator skip a migration. Read-only. */
export const assertForkHistoryIntact = Effect.fn("assertForkHistoryIntact")(function* () {
  const problems = forkHistoryProblems(yield* readForkHistory);
  if (problems.length > 0) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: `This database's fork migration history would skip fork migrations: ${problems.join(", ")}. It was probably written by a different fork build.`,
    });
  }
});

/** Runs pending fork migrations. Call after upstream's migrations and the history repair. */
export const runForkMigrations = Effect.fn("runForkMigrations")(function* () {
  yield* assertForkHistoryIntact();
  return yield* runForkMigrator({
    table: FORK_MIGRATIONS_TABLE,
    loader: Migrator.fromRecord(
      Object.fromEntries(
        forkMigrationEntries.map(([id, name, migration]) => [`${id}_${name}`, migration]),
      ),
    ),
  });
});

/** Whether startup would write fork migration state: a legacy row to move or a fork migration to run. */
export const hasPendingForkMigrations = Effect.fn("hasPendingForkMigrations")(function* (
  upstreamManifest: ReadonlyArray<readonly [number, string]>,
) {
  const sql = yield* SqlClient.SqlClient;
  if (yield* tableExists(sql, "effect_sql_migrations")) {
    const recorded = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM effect_sql_migrations
    `;
    const rows = recorded.map((row) => ({ id: row.migration_id, name: row.name }));
    if (legacyForkRows(rows, upstreamManifest).length > 0) return true;
  }
  const history = yield* readForkHistory;
  return Math.max(0, ...history.map(({ id }) => id)) < FORK_MIGRATION_HEAD;
});
