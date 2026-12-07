import { ProviderDriverKind, type CodexSettings } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as PlatformError from "effect/PlatformError";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";

export interface CodexHomeLayout {
  readonly mode: "direct" | "authOverlay";
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string | undefined;
  readonly continuationKey: string;
}

const KNOWN_SHARED_DIRECTORIES = [
  "sessions",
  "archived_sessions",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "skills",
  "plugins",
  "cache",
  "logs",
  "mcp-oauth-locks",
  "thread-writer-locks",
] as const;

// auth.lock guards the shadow home's private auth.json.
const PRIVATE_ENTRY_NAMES = new Set(["auth.json", "auth.lock", "models_cache.json"]);
// Codex writes originator-partitioned catalogs as models_cache.<originator>.json.
const PARTITIONED_MODELS_CACHE_PATTERN = /^models_cache\.[^.]+\.json$/;

function isPrivateEntryName(entryName: string): boolean {
  return PRIVATE_ENTRY_NAMES.has(entryName) || PARTITIONED_MODELS_CACHE_PATTERN.test(entryName);
}

// Finder maintains metadata separately for each directory, including shadow homes.
const SHADOW_LOCAL_ENTRY_NAMES = new Set(["log", "memories", "memories_v2", "tmp", ".DS_Store"]);
// Shadow homes may create local runtime locks first; replace them with shared links because they guard shared state.
const REPLACEABLE_SHARED_RUNTIME_ENTRIES = new Set([
  "mcp-oauth-locks",
  "thread-writer-locks",
  ".sqlite-maintenance.lock",
]);

// Windows SQLite names -wal/-shm beside a symlinked database rather than its target,
// which gave each shadow home a private WAL for a shared database (#79).
const SQLITE_SIDECAR_PATTERN = /^(.+\.sqlite)-(?:wal|shm|journal)$/;
const SQLITE_DATABASE_PATTERN = /\.sqlite$/i;
const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

/** Points an auth overlay's SQLite databases at the shared home so they keep one WAL. */
export function withCodexSqliteHome(
  layout: CodexHomeLayout,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (layout.mode !== "authOverlay" || environment.CODEX_SQLITE_HOME?.trim()) return environment;
  return { ...environment, CODEX_SQLITE_HOME: layout.sharedHomePath };
}

function resolveHomePath(path: Path.Path, home: string, value: string | undefined): string {
  const expanded =
    value && value.trim().length > 0 ? expandHomePath(value, home) : path.join(home, ".codex");
  return path.resolve(expanded);
}

export const resolveCodexHomeLayout = Effect.fn("resolveCodexHomeLayout")(function* (
  config: CodexSettings,
): Effect.fn.Return<CodexHomeLayout, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const sharedHomePath = resolveHomePath(path, home, config.homePath);
  const shadowHomePath = config.shadowHomePath.trim();
  if (shadowHomePath.length === 0) {
    return {
      mode: "direct",
      sharedHomePath,
      effectiveHomePath: config.homePath.trim().length > 0 ? sharedHomePath : undefined,
      continuationKey: `codex:home:${sharedHomePath}`,
    };
  }

  const effectiveHomePath = path.resolve(expandHomePath(shadowHomePath, home));
  return {
    mode: "authOverlay",
    sharedHomePath,
    effectiveHomePath,
    continuationKey: `codex:home:${sharedHomePath}`,
  };
});

// Codex accepts bundled plugins only from this path under CODEX_HOME. The shared
// config names the original home, so shadow homes must override it through their .tmp link.
const BUNDLED_MARKETPLACE = "openai-bundled";

const quoteCliArg = (value: string) => `"${value.replace(/["\\$`]/g, "\\$&")}"`;

export function codexHomeLaunchArgs(path: Path.Path, layout: CodexHomeLayout, launchArgs: string) {
  const homePath = layout.effectiveHomePath;
  if (layout.mode !== "authOverlay" || homePath === undefined) return launchArgs;
  const source = path.join(homePath, ".tmp", "bundled-marketplaces", BUNDLED_MARKETPLACE);
  const setting = `marketplaces.${BUNDLED_MARKETPLACE}.source=${JSON.stringify(source)}`;
  const override = `-c ${quoteCliArg(setting)}`;
  // User launch args come last so an explicit source still wins.
  return launchArgs.length > 0 ? `${override} ${launchArgs}` : override;
}

const CodexShadowHomeContext = {
  sharedHomePath: Schema.String,
  effectiveHomePath: Schema.String,
};

export class CodexShadowHomeFileSystemError extends Schema.TaggedError<CodexShadowHomeFileSystemError>()(
  "CodexShadowHomeFileSystemError",
  {
    ...CodexShadowHomeContext,
    operation: Schema.Literals(["readLink", "makeDirectory", "readDirectory", "remove", "symlink"]),
    path: Schema.String,
    targetPath: Schema.optional(Schema.String),
    entryName: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.targetPath === undefined ? "" : ` to '${this.targetPath}'`;
    return `Codex shadow home filesystem operation '${this.operation}' failed for '${this.path}'${target}.`;
  }
}

export class CodexShadowHomePathConflictError extends Schema.TaggedError<CodexShadowHomePathConflictError>()(
  "CodexShadowHomePathConflictError",
  CodexShadowHomeContext,
) {
  override get message(): string {
    return `Codex shadow home path '${this.effectiveHomePath}' must be different from the shared home path '${this.sharedHomePath}'.`;
  }
}

export class CodexShadowHomeEntryConflictError extends Schema.TaggedError<CodexShadowHomeEntryConflictError>()(
  "CodexShadowHomeEntryConflictError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    linkPath: Schema.String,
    targetPath: Schema.String,
    backupCommand: Schema.optional(Schema.String),
    strandedBackupPath: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const base = `Cannot create Codex shadow home entry '${this.entryName}' because '${this.linkPath}' already exists and is not a symlink.`;
    const stranded =
      this.strandedBackupPath === undefined
        ? ""
        : ` Some of its files were moved to '${this.strandedBackupPath}' and could not be moved back.`;
    const command =
      this.backupCommand === undefined
        ? ""
        : ` Stop Codex for this instance, then move the shadow's own database and its SQLite files aside: ${this.backupCommand}`;
    return `${base}${stranded}${command}`;
  }
}

export class CodexShadowHomePrivateEntrySymlinkError extends Schema.TaggedError<CodexShadowHomePrivateEntrySymlinkError>()(
  "CodexShadowHomePrivateEntrySymlinkError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    path: Schema.String,
  },
) {
  override get message(): string {
    return `Codex shadow home private entry '${this.entryName}' at '${this.path}' must be a real file, not a symlink.`;
  }
}

export const CodexShadowHomeError = Schema.Union([
  CodexShadowHomeFileSystemError,
  CodexShadowHomePathConflictError,
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePrivateEntrySymlinkError,
]);
export type CodexShadowHomeError = typeof CodexShadowHomeError.Type;

type LinkState =
  | {
      readonly _tag: "Missing";
    }
  | {
      readonly _tag: "NotSymlink";
    }
  | {
      readonly _tag: "Symlink";
      readonly target: string;
    };

function isNotSymlinkError(error: PlatformError.PlatformError): boolean {
  const cause = error.reason.cause;
  return (
    error.reason._tag === "Unknown" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "EINVAL"
  );
}

const readLinkState = Effect.fn("CodexHomeLayout.readLinkState")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly linkPath: string;
}): Effect.fn.Return<LinkState, CodexShadowHomeError> {
  return yield* input.fileSystem.readLink(input.linkPath).pipe(
    Effect.map((target): LinkState => ({ _tag: "Symlink", target })),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (cause.reason._tag === "NotFound") {
          return Effect.succeed<LinkState>({ _tag: "Missing" });
        }
        if (isNotSymlinkError(cause)) {
          return Effect.succeed<LinkState>({ _tag: "NotSymlink" });
        }
        return new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "readLink",
          path: input.linkPath,
          entryName: input.entryName,
          cause,
        });
      },
    }),
  );
});

const removePrivateSymlink = Effect.fn("CodexHomeLayout.removePrivateSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const privatePath = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: privatePath,
  });
  if (state._tag === "Symlink") {
    yield* input.fileSystem.remove(privatePath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: privatePath,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
  }
});

const ensureSymlink = Effect.fn("CodexHomeLayout.ensureSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const target = path.join(input.sharedHomePath, input.entryName);
  const link = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: link,
  });

  const createLink = input.fileSystem.symlink(target, link).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "symlink",
          path: link,
          targetPath: target,
          entryName: input.entryName,
          cause,
        }),
    }),
  );

  if (state._tag === "NotSymlink") {
    if (!REPLACEABLE_SHARED_RUNTIME_ENTRIES.has(input.entryName)) {
      return yield* new CodexShadowHomeEntryConflictError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName: input.entryName,
        linkPath: link,
        targetPath: target,
      });
    }

    if (input.entryName === "thread-writer-locks") {
      const lockNames = yield* input.fileSystem.readDirectory(link).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "readDirectory",
              path: link,
              entryName: input.entryName,
              cause,
            }),
        }),
      );
      // Codex deletes a thread lock on release, so one that is left may still guard a live
      // writer. Keep the local directory until a later setup finds none.
      if (lockNames.some((name) => name.endsWith(".lock") && name !== ".coordination.lock")) {
        return yield* Effect.logWarning(
          "Codex shadow home still has thread writer locks; it will share them on a later setup.",
          { path: link },
        );
      }
    }

    yield* input.fileSystem.remove(link, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: link,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    return yield* createLink;
  }

  if (state._tag === "Missing") {
    return yield* createLink;
  }

  const resolvedExisting = path.resolve(path.dirname(link), state.target);
  if (resolvedExisting !== target) {
    // The filesystem's own lookup applies its case rules; a dangling sidecar link still counts.
    const sidecarStates = SQLITE_DATABASE_PATTERN.test(input.entryName)
      ? yield* Effect.forEach(SQLITE_SIDECAR_SUFFIXES, (suffix) =>
          readLinkState({ ...input, linkPath: `${link}${suffix}` }),
        )
      : [];
    const sidecarsRemain = sidecarStates.some((sidecar) => sidecar._tag !== "Missing");
    if (sidecarsRemain) {
      return yield* Effect.logWarning(
        "Kept a Codex shadow home database link pointing at another home because SQLite files beside it belong to that database.",
        { path: link },
      );
    }
    yield* input.fileSystem.remove(link).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: link,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    yield* createLink;
  }
});

// Codex now opens its databases in the shared home, so sidecars of a shared database are
// leftovers. Empty ones go; any holding WAL or journal data is moved aside, never deleted.
const settleShadowSqliteSidecars = Effect.fn("CodexHomeLayout.settleShadowSqliteSidecars")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    // A Codex process from before this fix may still hold the file open on Windows.
    const warnUnsettled = (sidecarPath: string) => (cause: PlatformError.PlatformError) =>
      Effect.logWarning("Could not settle a leftover SQLite file in a Codex shadow home.", {
        path: sidecarPath,
        cause,
      });
    const shadowEntryNames = yield* input.fileSystem.readDirectory(input.effectiveHomePath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "readDirectory",
            path: input.effectiveHomePath,
            cause,
          }),
      }),
    );
    const sidecarsByDatabase = new Map<string, Array<string>>();
    for (const entryName of shadowEntryNames) {
      const database = SQLITE_SIDECAR_PATTERN.exec(entryName)?.[1];
      if (database === undefined) continue;
      sidecarsByDatabase.set(database, [...(sidecarsByDatabase.get(database) ?? []), entryName]);
    }

    for (const [database, sidecarNames] of sidecarsByDatabase) {
      // A shadow's own database (say, from an older Codex) may be open; its sidecars are live.
      // Beside a link to another home they belong to that database; ensureSymlink keeps both.
      const databasePath = path.join(input.effectiveHomePath, database);
      const databaseState = yield* readLinkState({
        ...input,
        entryName: database,
        linkPath: databasePath,
      });
      const sharesDatabase =
        databaseState._tag === "Missing" ||
        (databaseState._tag === "Symlink" &&
          path.resolve(input.effectiveHomePath, databaseState.target) ===
            path.join(input.sharedHomePath, database));
      if (!sharesDatabase) {
        yield* Effect.logWarning(
          "Left SQLite files alone in a Codex shadow home because its database is not the shared one.",
          { path: databasePath },
        );
        continue;
      }
      const regularSidecars: Array<{ readonly name: string; readonly size: bigint }> = [];
      for (const entryName of sidecarNames) {
        const sidecarPath = path.join(input.effectiveHomePath, entryName);
        const state = yield* readLinkState({ ...input, entryName, linkPath: sidecarPath });
        if (state._tag === "Symlink") {
          yield* input.fileSystem
            .remove(sidecarPath)
            .pipe(Effect.catchTags({ PlatformError: warnUnsettled(sidecarPath) }));
        } else if (state._tag === "NotSymlink") {
          const info = yield* input.fileSystem.stat(sidecarPath).pipe(Effect.option);
          if (Option.isSome(info)) regularSidecars.push({ name: entryName, size: info.value.size });
        }
      }
      if (regularSidecars.length === 0) continue;

      // -shm only indexes the WAL, so the group holds data only through -wal or -journal.
      const holdsData = regularSidecars.some(
        (sidecar) => !sidecar.name.endsWith("-shm") && sidecar.size > 0n,
      );
      const suffix = `.stale-${yield* Clock.currentTimeMillis}`;
      for (const sidecar of regularSidecars) {
        const sidecarPath = path.join(input.effectiveHomePath, sidecar.name);
        const settle = holdsData
          ? input.fileSystem.rename(sidecarPath, `${sidecarPath}${suffix}`)
          : input.fileSystem.remove(sidecarPath);
        yield* settle.pipe(Effect.catchTags({ PlatformError: warnUnsettled(sidecarPath) }));
      }
      if (holdsData) {
        yield* Effect.logWarning(
          "Moved SQLite WAL data left in a Codex shadow home aside; it was not applied to the shared database.",
          { files: regularSidecars.map((sidecar) => `${sidecar.name}${suffix}`) },
        );
      }
    }
  },
);

const ensureShadowAuthIsPrivate = Effect.fn("CodexHomeLayout.ensureShadowAuthIsPrivate")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const entryName = "auth.json";
    const authPath = path.join(input.effectiveHomePath, entryName);
    const state = yield* readLinkState({
      ...input,
      entryName,
      linkPath: authPath,
    });
    if (state._tag === "Symlink") {
      return yield* new CodexShadowHomePrivateEntrySymlinkError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName,
        path: authPath,
      });
    }
  },
);

function shadowLinkEntryNames(sharedEntryNames: ReadonlyArray<string>): ReadonlySet<string> {
  const entries = new Set<string>(KNOWN_SHARED_DIRECTORIES);
  for (const entryName of sharedEntryNames) {
    if (
      !isPrivateEntryName(entryName) &&
      !SHADOW_LOCAL_ENTRY_NAMES.has(entryName) &&
      !SQLITE_SIDECAR_PATTERN.test(entryName)
    ) {
      entries.add(entryName);
    }
  }
  return entries;
}

/** A regular file or directory in a shadow home where materializing would place a shared link. */
export interface CodexShadowHomeConflict {
  readonly entryName: string;
  readonly path: string;
  /** The shadow's own SQLite database and its sidecars, which must move together. */
  readonly sqliteFiles: ReadonlyArray<string> | undefined;
  /** Materializing moves it aside because Codex opens its databases in the shared home. */
  readonly autoSettle: boolean;
  /** Set when a permission, not the entry itself, keeps setup from linking it. */
  readonly reason?: "unreadable" | "readOnlyShadow" | "notRemovable";
}

// Real paths see through symlinked parents, and on Windows the native call returns the stored case.
const pathIdentity = (fileSystem: FileSystem.FileSystem, path: Path.Path, value: string) =>
  fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => path.resolve(value)));

const sameDirectory = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  left: string,
  right: string,
) {
  return (
    (yield* pathIdentity(fileSystem, path, left)) === (yield* pathIdentity(fileSystem, path, right))
  );
});

const isWritable = (fileSystem: FileSystem.FileSystem, directory: string) =>
  fileSystem.access(directory, { writable: true }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

const canChangeDirectoryEntries = (fileSystem: FileSystem.FileSystem, directory: string) =>
  // Stat the dot entry without normalizing it away to check traversal of the directory itself.
  fileSystem.stat(`${directory}/.`).pipe(
    Effect.flatMap(() => isWritable(fileSystem, directory)),
    Effect.orElseSucceed(() => false),
  );

const canCreateShadow = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
): Effect.fn.Return<boolean> {
  const info = yield* fileSystem.stat(directory).pipe(Effect.result);
  if (info._tag === "Success") return yield* canChangeDirectoryEntries(fileSystem, directory);
  if (info.failure.reason._tag !== "NotFound") return false;
  if (
    yield* fileSystem.readLink(directory).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
  ) {
    return false;
  }
  const parent = path.dirname(directory);
  return parent !== directory && (yield* canCreateShadow(fileSystem, path, parent));
});

const canRemoveRuntimeEntry = Effect.fnUntraced(function* (
  context: Parameters<typeof readLinkState>[0],
  path: Path.Path,
): Effect.fn.Return<boolean, CodexShadowHomeError> {
  const { fileSystem, linkPath } = context;
  const state = yield* readLinkState(context);
  if (state._tag !== "NotSymlink") return true;
  const info = yield* fileSystem.stat(linkPath).pipe(Effect.option);
  if (Option.isNone(info)) return false;
  if (info.value.type !== "Directory") return true;
  const names = yield* fileSystem.readDirectory(linkPath).pipe(Effect.option);
  if (Option.isNone(names)) return false;
  if (names.value.length === 0) return true;
  if (!(yield* canChangeDirectoryEntries(fileSystem, linkPath))) return false;
  for (const name of names.value) {
    if (
      !(yield* canRemoveRuntimeEntry({ ...context, linkPath: path.join(linkPath, name) }, path))
    ) {
      return false;
    }
  }
  return true;
});

// Renaming out of the shadow into a sibling backup needs both directories writable and on one filesystem.
const backupParentAccepts = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  effectiveHomePath: string,
) {
  const parent = path.dirname(effectiveHomePath);
  const [shadowInfo, parentInfo, shadowWritable, parentWritable] = yield* Effect.all([
    fileSystem.stat(effectiveHomePath).pipe(Effect.option),
    fileSystem.stat(parent).pipe(Effect.option),
    isWritable(fileSystem, effectiveHomePath),
    isWritable(fileSystem, parent),
  ]);
  return (
    shadowWritable &&
    parentWritable &&
    Option.isSome(shadowInfo) &&
    Option.isSome(parentInfo) &&
    shadowInfo.value.dev === parentInfo.value.dev
  );
});

const sharedMemoriesV2LinkPath = Effect.fn("CodexHomeLayout.sharedMemoriesV2LinkPath")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
  }): Effect.fn.Return<string | undefined, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const entryName = "memories_v2";
    const linkPath = path.join(input.effectiveHomePath, entryName);
    const state = yield* readLinkState({
      ...input,
      entryName,
      linkPath,
    });
    if (state._tag !== "Symlink") return undefined;

    const resolvedTarget = path.resolve(path.dirname(linkPath), state.target);
    const sharedTarget = path.join(input.sharedHomePath, entryName);
    return resolvedTarget === sharedTarget ||
      (yield* sameDirectory(input.fileSystem, path, resolvedTarget, sharedTarget))
      ? linkPath
      : undefined;
  },
);

const removeSharedMemoriesV2Link = Effect.fn("CodexHomeLayout.removeSharedMemoriesV2Link")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const linkPath = yield* sharedMemoriesV2LinkPath(input);
    if (linkPath === undefined) return;
    yield* input.fileSystem.remove(linkPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: linkPath,
            entryName: "memories_v2",
            cause,
          }),
      }),
    );
  },
);

/**
 * Read-only: what materializing this shadow home would have to move aside or refuse.
 * `checkAccess` also reports links setup would fail to list, add or replace; setup leaves it off
 * and meets those failures itself.
 */
export const inspectCodexShadowHome = Effect.fn("inspectCodexShadowHome")(function* (
  layout: CodexHomeLayout,
  options: { readonly sqliteHome: string | undefined; readonly checkAccess?: boolean },
): Effect.fn.Return<
  ReadonlyArray<CodexShadowHomeConflict>,
  CodexShadowHomeError,
  FileSystem.FileSystem | Path.Path
> {
  const effectiveHomePath = layout.effectiveHomePath;
  if (layout.mode !== "authOverlay" || !effectiveHomePath) return [];
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // A shadow that resolves to the shared home would have its shared databases moved aside.
  if (yield* sameDirectory(fileSystem, path, effectiveHomePath, layout.sharedHomePath)) {
    return yield* new CodexShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }
  const context = { fileSystem, sharedHomePath: layout.sharedHomePath, effectiveHomePath };
  const sharedEntryNames = yield* fileSystem.readDirectory(layout.sharedHomePath).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed<ReadonlyArray<string>>([])
          : new CodexShadowHomeFileSystemError({
              ...context,
              operation: "readDirectory",
              path: layout.sharedHomePath,
              cause,
            }),
    }),
  );
  const autoSettle =
    // Codex resolves a relative CODEX_SQLITE_HOME against each session's working directory.
    options.sqliteHome !== undefined &&
    path.isAbsolute(options.sqliteHome) &&
    (yield* sameDirectory(fileSystem, path, options.sqliteHome, layout.sharedHomePath)) &&
    (yield* backupParentAccepts(fileSystem, path, effectiveHomePath));
  const conflicts: Array<CodexShadowHomeConflict> = [];
  let shadowReadOnly =
    options.checkAccess === true &&
    !(yield* canChangeDirectoryEntries(fileSystem, effectiveHomePath));
  if (options.checkAccess === true) {
    const listing = yield* fileSystem.readDirectory(effectiveHomePath).pipe(Effect.result);
    if (listing._tag === "Failure") {
      const missing = listing.failure.reason._tag === "NotFound";
      const creatable = missing && (yield* canCreateShadow(fileSystem, path, effectiveHomePath));
      if (creatable) {
        shadowReadOnly = false;
      } else {
        return [
          {
            entryName: path.basename(effectiveHomePath),
            path: effectiveHomePath,
            sqliteFiles: undefined,
            autoSettle: false,
            reason: missing ? "readOnlyShadow" : "unreadable",
          },
        ];
      }
    }
    if (listing._tag === "Success" && shadowReadOnly) {
      for (const entryName of listing.success) {
        if (entryName === "auth.json" || !isPrivateEntryName(entryName)) continue;
        const linkPath = path.join(effectiveHomePath, entryName);
        const state = yield* readLinkState({ ...context, entryName, linkPath });
        if (state._tag === "Symlink") {
          conflicts.push({
            entryName,
            path: linkPath,
            sqliteFiles: undefined,
            autoSettle: false,
            reason: "readOnlyShadow",
          });
        }
      }
    }
  }
  // ensureShadowAuthIsPrivate refuses this one; nothing moves it aside.
  const authPath = path.join(effectiveHomePath, "auth.json");
  const authState = yield* readLinkState({
    ...context,
    entryName: "auth.json",
    linkPath: authPath,
  });
  if (authState._tag === "Symlink") {
    conflicts.push({
      entryName: "auth.json",
      path: authPath,
      sqliteFiles: undefined,
      autoSettle: false,
    });
  }
  const sharedMemoriesV2Link = yield* sharedMemoriesV2LinkPath(context);
  if (sharedMemoriesV2Link !== undefined) {
    conflicts.push({
      entryName: "memories_v2",
      path: sharedMemoriesV2Link,
      sqliteFiles: undefined,
      autoSettle: yield* isWritable(fileSystem, effectiveHomePath),
    });
  }
  for (const entryName of shadowLinkEntryNames(sharedEntryNames)) {
    if (PRIVATE_ENTRY_NAMES.has(entryName)) continue;
    const entryPath = path.join(effectiveHomePath, entryName);
    const state = yield* readLinkState({ ...context, entryName, linkPath: entryPath });
    const target = path.join(layout.sharedHomePath, entryName);
    // Mirrors when ensureSymlink adds a link or replaces the entry with one.
    let relinks =
      state._tag === "Missing" ||
      (state._tag === "Symlink" && path.resolve(effectiveHomePath, state.target) !== target);
    if (
      shadowReadOnly &&
      relinks &&
      state._tag === "Symlink" &&
      SQLITE_DATABASE_PATTERN.test(entryName)
    ) {
      for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
        const sidecar = `${entryName}${suffix}`;
        const sidecarState = yield* readLinkState({
          ...context,
          entryName: sidecar,
          linkPath: `${entryPath}${suffix}`,
        });
        if (sidecarState._tag !== "Missing") relinks = false;
      }
    }
    if (REPLACEABLE_SHARED_RUNTIME_ENTRIES.has(entryName) && state._tag === "NotSymlink") {
      relinks = true;
      // ensureSymlink lists a local thread-writer-locks before replacing it.
      if (entryName === "thread-writer-locks") {
        const info = yield* fileSystem.stat(entryPath).pipe(Effect.option);
        if (Option.isNone(info) || info.value.type !== "Directory") {
          conflicts.push({ entryName, path: entryPath, sqliteFiles: undefined, autoSettle: false });
          continue;
        }
        if (options.checkAccess === true) {
          const lockNames = yield* fileSystem.readDirectory(entryPath).pipe(Effect.option);
          if (Option.isNone(lockNames)) {
            conflicts.push({
              entryName,
              path: entryPath,
              sqliteFiles: undefined,
              autoSettle: false,
              reason: "unreadable",
            });
            continue;
          }
          relinks = !lockNames.value.some(
            (name) => name.endsWith(".lock") && name !== ".coordination.lock",
          );
        }
      }
    }
    if (
      options.checkAccess === true &&
      relinks &&
      state._tag === "NotSymlink" &&
      REPLACEABLE_SHARED_RUNTIME_ENTRIES.has(entryName) &&
      !(yield* canRemoveRuntimeEntry({ ...context, entryName, linkPath: entryPath }, path))
    ) {
      conflicts.push({
        entryName,
        path: entryPath,
        sqliteFiles: undefined,
        autoSettle: false,
        reason: "notRemovable",
      });
      continue;
    }
    if (relinks && shadowReadOnly) {
      conflicts.push({
        entryName,
        path: entryPath,
        sqliteFiles: undefined,
        autoSettle: false,
        reason: "readOnlyShadow",
      });
      continue;
    }
    if (REPLACEABLE_SHARED_RUNTIME_ENTRIES.has(entryName) || state._tag !== "NotSymlink") continue;
    const entryInfo = yield* fileSystem.stat(entryPath).pipe(Effect.option);
    // Only a regular file is a database; a directory named *.sqlite stays a plain conflict.
    if (
      !SQLITE_DATABASE_PATTERN.test(entryName) ||
      Option.isNone(entryInfo) ||
      entryInfo.value.type !== "File"
    ) {
      conflicts.push({ entryName, path: entryPath, sqliteFiles: undefined, autoSettle: false });
      continue;
    }
    const sqliteFiles = [entryName];
    // Sidecars are files, or links an older build made; anything else is not moved.
    let sidecarsMovable = true;
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      const sidecar = `${entryName}${suffix}`;
      const sidecarPath = path.join(effectiveHomePath, sidecar);
      const sidecarState = yield* readLinkState({
        ...context,
        entryName: sidecar,
        linkPath: sidecarPath,
      });
      if (sidecarState._tag === "Missing") continue;
      sqliteFiles.push(sidecar);
      if (sidecarState._tag === "NotSymlink") {
        const sidecarInfo = yield* fileSystem.stat(sidecarPath).pipe(Effect.option);
        if (Option.isNone(sidecarInfo) || sidecarInfo.value.type !== "File")
          sidecarsMovable = false;
      }
    }
    conflicts.push({
      entryName,
      path: entryPath,
      sqliteFiles,
      autoSettle: autoSettle && sidecarsMovable,
    });
  }
  return conflicts;
});

function backupDirectoryFor(path: Path.Path, effectiveHomePath: string, millis: number): string {
  const stamp = DateTime.formatIso(DateTime.makeUnsafe(millis))
    .replace(/\.\d{3}Z$/, "Z")
    .replace(/[-:]/g, "");
  return path.join(
    path.dirname(effectiveHomePath),
    `${path.basename(effectiveHomePath)}-conflict-backup-${stamp}`,
  );
}

function backupCommandFor(
  platform: NodeJS.Platform,
  directory: string,
  files: ReadonlyArray<string>,
): string {
  if (platform === "win32") {
    const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
    return `New-Item -ItemType Directory -Force -Path ${quote(directory)} | Out-Null; Move-Item -LiteralPath ${files.map(quote).join(",")} -Destination ${quote(directory)}`;
  }
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return `mkdir -p ${quote(directory)} && mv ${files.map(quote).join(" ")} ${quote(directory)}/`;
}

// Moves the shadow's own databases with their sidecars, all or nothing. Rename is the only
// operation, so a file Windows holds open or a backup on another filesystem refuses the move.
const moveShadowDatabaseAside = Effect.fn("CodexHomeLayout.moveShadowDatabaseAside")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly files: ReadonlyArray<string>;
    readonly backupDirectory: string;
  }): Effect.fn.Return<
    { readonly moved: true } | { readonly moved: false; readonly stranded: boolean },
    never,
    Path.Path
  > {
    const path = yield* Path.Path;
    const { fileSystem, files, backupDirectory } = input;
    const made = yield* fileSystem
      .makeDirectory(backupDirectory, { recursive: true })
      .pipe(Effect.exit);
    if (made._tag === "Failure") return { moved: false, stranded: false };
    const moved: Array<string> = [];
    for (const name of files) {
      const destination = path.join(backupDirectory, name);
      // Rename replaces an existing file, so never move onto an earlier backup.
      const destinationState = yield* readLinkState({
        ...input,
        entryName: name,
        linkPath: destination,
      }).pipe(Effect.option);
      const renamed =
        Option.isSome(destinationState) && destinationState.value._tag === "Missing"
          ? yield* fileSystem
              .rename(path.join(input.effectiveHomePath, name), destination)
              .pipe(Effect.exit)
          : undefined;
      if (renamed === undefined || renamed._tag === "Failure") {
        let stranded = false;
        for (const back of moved.toReversed()) {
          const restored = yield* fileSystem
            .rename(path.join(backupDirectory, back), path.join(input.effectiveHomePath, back))
            .pipe(Effect.exit);
          if (restored._tag === "Failure") stranded = true;
        }
        return { moved: false, stranded };
      }
      moved.push(name);
    }
    return { moved: true };
  },
);

// Shadow setup runs again for each session; concurrent runs must not split a database from its WAL.
const shadowHomeLock = Semaphore.makeUnsafe(1);

export const materializeCodexShadowHome = (
  layout: CodexHomeLayout,
  options: { readonly sqliteHome: string | undefined },
) => shadowHomeLock.withPermit(materializeCodexShadowHomeUnlocked(layout, options));

const materializeCodexShadowHomeUnlocked = Effect.fn("materializeCodexShadowHome")(function* (
  layout: CodexHomeLayout,
  options: { readonly sqliteHome: string | undefined },
) {
  if (layout.mode !== "authOverlay") return;
  const effectiveHomePath = layout.effectiveHomePath;
  if (!effectiveHomePath) return;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (
    layout.sharedHomePath === effectiveHomePath ||
    (yield* sameDirectory(fileSystem, path, effectiveHomePath, layout.sharedHomePath))
  ) {
    return yield* new CodexShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }

  const makeDirectory = (directoryPath: string) =>
    fileSystem.makeDirectory(directoryPath, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "makeDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  yield* Effect.all(
    [
      makeDirectory(layout.sharedHomePath),
      makeDirectory(effectiveHomePath),
      ...KNOWN_SHARED_DIRECTORIES.map((directory) =>
        makeDirectory(path.join(layout.sharedHomePath, directory)),
      ),
    ],
    { concurrency: "unbounded" },
  );

  const readDirectoryEntries = (directoryPath: string) =>
    fileSystem.readDirectory(directoryPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "readDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  const [sharedEntryNames, shadowEntryNames] = yield* Effect.all(
    [readDirectoryEntries(layout.sharedHomePath), readDirectoryEntries(effectiveHomePath)],
    { concurrency: "unbounded" },
  );
  const entries = shadowLinkEntryNames(sharedEntryNames);

  const conflicts = yield* inspectCodexShadowHome(layout, options);
  const platform = yield* HostProcess.Platform;
  const backupDirectory = backupDirectoryFor(
    path,
    effectiveHomePath,
    yield* Clock.currentTimeMillis,
  );
  // Refuse before moving databases or unlinking entries.
  const blocker = conflicts.find((conflict) => !conflict.autoSettle);
  if (blocker !== undefined && blocker.sqliteFiles === undefined) {
    return yield* blocker.entryName === "auth.json"
      ? new CodexShadowHomePrivateEntrySymlinkError({
          sharedHomePath: layout.sharedHomePath,
          effectiveHomePath,
          entryName: blocker.entryName,
          path: blocker.path,
        })
      : new CodexShadowHomeEntryConflictError({
          sharedHomePath: layout.sharedHomePath,
          effectiveHomePath,
          entryName: blocker.entryName,
          linkPath: blocker.path,
          targetPath: path.join(layout.sharedHomePath, blocker.entryName),
        });
  }
  const sqliteConflicts = blocker === undefined ? conflicts : [blocker];
  const first = sqliteConflicts.find((conflict) => conflict.sqliteFiles !== undefined);
  if (first !== undefined) {
    const files = sqliteConflicts.flatMap((conflict) => conflict.sqliteFiles ?? []);
    const result =
      blocker === undefined
        ? yield* moveShadowDatabaseAside({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            files,
            backupDirectory,
          })
        : { moved: false as const, stranded: false };
    if (!result.moved) {
      return yield* new CodexShadowHomeEntryConflictError({
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        entryName: first.entryName,
        linkPath: first.path,
        targetPath: path.join(layout.sharedHomePath, first.entryName),
        backupCommand: backupCommandFor(
          platform,
          backupDirectory,
          files.map((name) => path.join(effectiveHomePath, name)),
        ),
        ...(result.stranded ? { strandedBackupPath: backupDirectory } : {}),
      });
    }
    yield* Effect.logWarning(
      "Moved a Codex shadow home's own SQLite database aside so the shadow can share the home's database.",
      { files, backup: backupDirectory },
    );
  }

  yield* Effect.forEach(
    shadowEntryNames,
    (entryName) =>
      entryName !== "auth.json" && isPrivateEntryName(entryName)
        ? removePrivateSymlink({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            entryName,
          })
        : Effect.void,
    { discard: true },
  );

  // Older releases linked this shared directory into every shadow. Remove only the link; the
  // shared target and any real, instance-local memories_v2 directory remain untouched.
  yield* removeSharedMemoriesV2Link({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
  });

  yield* settleShadowSqliteSidecars({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
  });

  yield* Effect.forEach(
    entries,
    (entryName) => {
      if (isPrivateEntryName(entryName)) {
        return Effect.void;
      }
      return ensureSymlink({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        entryName,
      });
    },
    { discard: true },
  );

  yield* ensureShadowAuthIsPrivate({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
  });
});

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}
