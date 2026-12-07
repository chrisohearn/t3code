import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CodexSettings } from "@t3tools/contracts";
import { unmanagedProviders } from "../policy/managedProviders.ts";
import { unmanagedSettings } from "../policy/managedSettings.ts";
import {
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
} from "../provider/Drivers/CodexHomeLayout.ts";
import { inspectConfiguredCodexShadowHomes } from "./codexShadowPreflight.ts";

const decodeCodexSettings = Schema.decodeSync(CodexSettings);

// Windows ignores the mode, and root reads and writes regardless of it.
const permissionsApply =
  symlinksSupported &&
  HostProcess.Platform.defaultValue() !== "win32" &&
  HostProcess.Username.defaultValue() !== "root";

const withMode = <A, E, R>(target: string, mode: number, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.chmod(target, mode);
    return yield* effect.pipe(Effect.ensuring(fileSystem.chmod(target, 0o755).pipe(Effect.orDie)));
  });

// One configured instance whose shadow setup has already linked to the shared home.
const prepareLinkedShadow = Effect.fn("prepareLinkedShadow")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-state-" });
  const sharedHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-codex-shared-" });
  const shadowHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-codex-shadow-" });
  const config = { homePath: sharedHome, shadowHomePath: shadowHome };
  yield* fileSystem.writeFileString(
    path.join(stateDir, "settings.json"),
    JSON.stringify({ providerInstances: { codex_work: { driver: "codex", config } } }),
  );
  const layout = yield* resolveCodexHomeLayout(decodeCodexSettings(config));
  yield* materializeCodexShadowHome(layout, { sqliteHome: sharedHome });
  expect(yield* inspectConfiguredCodexShadowHomes(stateDir)).toMatchObject({ status: "ready" });
  return { stateDir, sharedHome, shadowHome };
});

it.layer(NodeServices.layer)("inspectConfiguredCodexShadowHomes", (it) => {
  describe("Codex shadow homes", () => {
    it.effect.skipIf(!symlinksSupported)(
      "reports a shadow's own copy of a shared database without changing anything",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-state-" });
          const sharedHome = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-codex-shared-",
          });
          const otherSqliteHome = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-codex-sqlite-",
          });
          // Managed instances get a shadow under the state directory without a configured path.
          const managedShadow = path.join(stateDir, "providers", "codex", "codex_pro", "shadow");
          const workShadow = path.join(stateDir, "work-shadow");
          const linkShadow = path.join(stateDir, "link-shadow");
          const legacyShadow = path.join(stateDir, "legacy-shadow");
          // Codex follows a symlinked CODEX_SQLITE_HOME into the shared home.
          const sqliteHomeLink = path.join(otherSqliteHome, "shared-link");
          yield* fileSystem.symlink(sharedHome, sqliteHomeLink);
          yield* fileSystem.writeFileString(
            path.join(stateDir, "settings.json"),
            JSON.stringify({
              providerInstances: {
                codex_pro: {
                  driver: "codex",
                  config: { setupMode: "managed", homePath: sharedHome },
                },
                codex_work: {
                  driver: "codex",
                  config: { homePath: sharedHome, shadowHomePath: workShadow },
                  environment: [{ name: "CODEX_SQLITE_HOME", value: otherSqliteHome }],
                },
                codex_link: {
                  driver: "codex",
                  config: { homePath: sharedHome, shadowHomePath: linkShadow },
                  environment: [{ name: "CODEX_SQLITE_HOME", value: sqliteHomeLink }],
                },
              },
              // Startup still migrates this pre-instance key into the default Codex instance.
              providers: { codex: { homePath: sharedHome, shadowHomePath: legacyShadow } },
            }),
          );
          yield* fileSystem.writeFileString(
            path.join(sharedHome, "memories_v2_1.sqlite"),
            "shared",
          );
          for (const shadow of [managedShadow, workShadow, linkShadow, legacyShadow]) {
            yield* fileSystem.makeDirectory(shadow, { recursive: true });
            for (const name of ["memories_v2_1.sqlite", "memories_v2_1.sqlite-wal"]) {
              yield* fileSystem.writeFileString(path.join(shadow, name), `own ${name}`);
            }
          }
          const listing = Effect.fn("listing")(function* () {
            return {
              state: (yield* fileSystem.readDirectory(stateDir, { recursive: true })).toSorted(),
              shared: (yield* fileSystem.readDirectory(sharedHome)).toSorted(),
            };
          });
          const before = yield* listing();

          const report = yield* inspectConfiguredCodexShadowHomes(stateDir);

          expect(report.status).toBe("not-ready");
          expect(report.instances).toEqual([
            {
              instanceId: "codex_pro",
              shadowHomePath: managedShadow,
              status: "auto-settle",
              conflicts: [
                {
                  entryName: "memories_v2_1.sqlite",
                  path: path.join(managedShadow, "memories_v2_1.sqlite"),
                  autoSettle: true,
                },
              ],
            },
            {
              instanceId: "codex_work",
              shadowHomePath: workShadow,
              status: "not-ready",
              conflicts: [
                {
                  entryName: "memories_v2_1.sqlite",
                  path: path.join(workShadow, "memories_v2_1.sqlite"),
                  autoSettle: false,
                },
              ],
            },
            ...[
              ["codex_link", linkShadow],
              ["codex", legacyShadow],
            ].map(([instanceId, shadow]) => ({
              instanceId,
              shadowHomePath: shadow,
              status: "auto-settle",
              conflicts: [
                {
                  entryName: "memories_v2_1.sqlite",
                  path: path.join(shadow!, "memories_v2_1.sqlite"),
                  autoSettle: true,
                },
              ],
            })),
          ]);
          expect(yield* listing()).toEqual(before);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "is not ready for a shared auth.json or a home path held in a secret",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-state-" });
          const sharedHome = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-codex-shared-",
          });
          const authShadow = path.join(stateDir, "auth-shadow");
          yield* fileSystem.writeFileString(path.join(sharedHome, "auth.json"), "{}");
          yield* fileSystem.makeDirectory(authShadow, { recursive: true });
          yield* fileSystem.symlink(
            path.join(sharedHome, "auth.json"),
            path.join(authShadow, "auth.json"),
          );
          yield* fileSystem.writeFileString(
            path.join(stateDir, "settings.json"),
            JSON.stringify({
              providerInstances: {
                codex_auth: {
                  driver: "codex",
                  config: { homePath: sharedHome, shadowHomePath: authShadow },
                },
                codex_secret: {
                  driver: "codex",
                  config: { homePath: sharedHome, shadowHomePath: path.join(stateDir, "s") },
                  environment: [
                    {
                      name: "CODEX_SQLITE_HOME",
                      value: "",
                      secret: { provider: "vault", reference: "codex/sqlite-home" },
                    },
                  ],
                },
              },
            }),
          );

          const report = yield* inspectConfiguredCodexShadowHomes(stateDir);

          expect(report.status).toBe("not-ready");
          expect(
            report.instances.map(({ instanceId, status, conflicts }) => ({
              instanceId,
              status,
              entries: conflicts.map((conflict) => conflict.entryName),
            })),
          ).toEqual([
            { instanceId: "codex_auth", status: "not-ready", entries: ["auth.json"] },
            { instanceId: "codex_secret", status: "unknown", entries: [] },
          ]);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "inspects instances as the managed policy lays them out",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-state-" });
          const sharedHome = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-codex-shared-",
          });
          const shadow = path.join(stateDir, "providers", "codex", "codex_pro", "shadow");
          yield* fileSystem.writeFileString(
            path.join(stateDir, "settings.json"),
            JSON.stringify({
              providerInstances: {
                codex_pro: {
                  driver: "codex",
                  config: { setupMode: "managed", homePath: sharedHome },
                },
              },
            }),
          );
          yield* fileSystem.writeFileString(
            path.join(sharedHome, "memories_v2_1.sqlite"),
            "shared",
          );
          yield* fileSystem.makeDirectory(shadow, { recursive: true });
          yield* fileSystem.writeFileString(path.join(shadow, "memories_v2_1.sqlite"), "own");
          // A policy that pins CODEX_SQLITE_HOME away from the shared home.
          const policy = {
            settings: unmanagedSettings,
            providers: {
              ...unmanagedProviders,
              applyLimits: (settings: Parameters<typeof unmanagedProviders.applyLimits>[0]) => ({
                ...settings,
                providerInstances: Object.fromEntries(
                  Object.entries(settings.providerInstances).map(([id, instance]) => [
                    id,
                    {
                      ...instance,
                      environment: [
                        { name: "CODEX_SQLITE_HOME", value: stateDir, sensitive: false },
                      ],
                    },
                  ]),
                ),
              }),
            },
          };

          const report = yield* inspectConfiguredCodexShadowHomes(stateDir, policy);

          expect(report.status).toBe("not-ready");
          expect(report.instances.map((instance) => instance.status)).toEqual(["not-ready"]);
          // Startup never sets up a Codex instance the policy disallows.
          expect(
            yield* inspectConfiguredCodexShadowHomes(stateDir, {
              ...policy,
              providers: { ...policy.providers, isDriverAllowed: () => false },
            }),
          ).toEqual({ status: "ready", instances: [] });
        }),
    );

    it.effect("is not ready when settings.json exists but cannot be read", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-state-" });
        yield* fileSystem.makeDirectory(path.join(stateDir, "settings.json"));

        const report = yield* inspectConfiguredCodexShadowHomes(stateDir);

        expect(report.status).toBe("not-ready");
        expect(report.instances.map((instance) => instance.status)).toEqual(["unknown"]);
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "uses CODEX_HOME when the shadow path is configured without homePath",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-state-" });
          const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-home-" });
          const sharedHome = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-codex-shared-",
          });
          const shadowHome = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-codex-shadow-",
          });
          yield* fileSystem.writeFileString(path.join(sharedHome, "config.toml"), "shared");
          yield* fileSystem.writeFileString(path.join(shadowHome, "config.toml"), "local");
          yield* fileSystem.writeFileString(
            path.join(stateDir, "settings.json"),
            JSON.stringify({
              providerInstances: {
                codex_work: {
                  driver: "codex",
                  config: { shadowHomePath: shadowHome },
                  environment: [{ name: "CODEX_HOME", value: sharedHome }],
                },
              },
            }),
          );

          const report = yield* inspectConfiguredCodexShadowHomes(stateDir).pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
          );

          expect(report.status).toBe("not-ready");
          expect(report.instances).toEqual([
            {
              instanceId: "codex_work",
              shadowHomePath: shadowHome,
              status: "not-ready",
              conflicts: [
                {
                  entryName: "config.toml",
                  path: path.join(shadowHome, "config.toml"),
                  autoSettle: false,
                },
              ],
            },
          ]);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "uses CODEX_HOME when homePath contains only whitespace",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-state-" });
          const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-home-" });
          const sharedHome = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-codex-shared-",
          });
          const shadowHome = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-codex-shadow-",
          });
          yield* fileSystem.writeFileString(path.join(sharedHome, "config.toml"), "shared");
          yield* fileSystem.writeFileString(path.join(shadowHome, "config.toml"), "local");
          yield* fileSystem.writeFileString(
            path.join(stateDir, "settings.json"),
            JSON.stringify({
              providerInstances: {
                codex_work: {
                  driver: "codex",
                  config: { homePath: "   ", shadowHomePath: shadowHome },
                  environment: [{ name: "CODEX_HOME", value: sharedHome }],
                },
              },
            }),
          );

          const report = yield* inspectConfiguredCodexShadowHomes(stateDir).pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
          );

          expect(report.status).toBe("not-ready");
          expect(report.instances[0]).toMatchObject({
            instanceId: "codex_work",
            shadowHomePath: shadowHome,
            status: "not-ready",
            conflicts: [
              {
                entryName: "config.toml",
                path: path.join(shadowHome, "config.toml"),
                autoSettle: false,
              },
            ],
          });
        }),
    );

    it.effect.skipIf(!permissionsApply)(
      "marks a shared memories_v2 link not-ready when its shadow directory is read-only",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { stateDir, sharedHome, shadowHome } = yield* prepareLinkedShadow();
          const sharedMemories = path.join(sharedHome, "memories_v2");
          const shadowMemories = path.join(shadowHome, "memories_v2");
          yield* fileSystem.makeDirectory(sharedMemories);
          yield* fileSystem.symlink(sharedMemories, shadowMemories);

          const report = yield* withMode(
            shadowHome,
            0o555,
            inspectConfiguredCodexShadowHomes(stateDir),
          );

          expect(report.status).toBe("not-ready");
          expect(report.instances).toEqual([
            {
              instanceId: "codex_work",
              shadowHomePath: shadowHome,
              status: "not-ready",
              conflicts: [
                {
                  entryName: "memories_v2",
                  path: shadowMemories,
                  autoSettle: false,
                },
              ],
            },
          ]);
          expect(yield* fileSystem.readLink(shadowMemories)).toBe(sharedMemories);
        }),
    );

    it.effect.skipIf(!permissionsApply)(
      "is not ready when setup cannot list a local thread-writer-locks directory",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { stateDir, shadowHome } = yield* prepareLinkedShadow();
          const locks = path.join(shadowHome, "thread-writer-locks");
          yield* fileSystem.remove(locks);
          yield* fileSystem.makeDirectory(locks);

          const report = yield* withMode(locks, 0o000, inspectConfiguredCodexShadowHomes(stateDir));

          expect(report.status).toBe("not-ready");
          expect(report.instances).toEqual([
            {
              instanceId: "codex_work",
              shadowHomePath: shadowHome,
              status: "not-ready",
              conflicts: [{ entryName: "thread-writer-locks", path: locks, autoSettle: false }],
              detail: expect.stringContaining(locks),
            },
          ]);
        }),
    );

    it.effect.skipIf(!permissionsApply)(
      "is not ready for a read-only shadow only when setup must add or replace a link",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { stateDir, sharedHome, shadowHome } = yield* prepareLinkedShadow();
          const readOnly = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            withMode(shadowHome, 0o555, effect);
          // Setup keeps a local lock directory that still holds a thread lock.
          const locks = path.join(shadowHome, "thread-writer-locks");
          yield* fileSystem.remove(locks);
          yield* fileSystem.makeDirectory(locks);
          yield* fileSystem.writeFileString(path.join(locks, "thread.lock"), "");
          expect(yield* inspectConfiguredCodexShadowHomes(stateDir)).toMatchObject({
            status: "ready",
          });
          expect(yield* readOnly(inspectConfiguredCodexShadowHomes(stateDir))).toMatchObject({
            status: "ready",
          });

          yield* fileSystem.writeFileString(path.join(sharedHome, "config.toml"), "shared");
          const report = yield* readOnly(inspectConfiguredCodexShadowHomes(stateDir));

          expect(report.status).toBe("not-ready");
          expect(report.instances).toEqual([
            {
              instanceId: "codex_work",
              shadowHomePath: shadowHome,
              status: "not-ready",
              conflicts: [
                {
                  entryName: "config.toml",
                  path: path.join(shadowHome, "config.toml"),
                  autoSettle: false,
                },
              ],
              detail: expect.stringContaining("not writable"),
            },
          ]);
        }),
    );

    it.effect.skipIf(!permissionsApply)(
      "checks the nearest existing parent of a missing shadow",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { stateDir, sharedHome } = yield* prepareLinkedShadow();
          const parent = path.join(stateDir, "shadow-parent");
          const shadowHomePath = path.join(parent, "missing", "shadow");
          yield* fs.makeDirectory(parent);
          yield* fs.writeFileString(
            path.join(stateDir, "settings.json"),
            JSON.stringify({
              providerInstances: {
                codex_work: { driver: "codex", config: { homePath: sharedHome, shadowHomePath } },
              },
            }),
          );
          const inspect = inspectConfiguredCodexShadowHomes(stateDir);
          expect(yield* inspect).toMatchObject({ status: "ready" });
          expect(yield* withMode(parent, 0o555, inspect)).toMatchObject({ status: "not-ready" });
          expect(yield* fs.exists(shadowHomePath)).toBe(false);
        }),
    );

    it.effect.skipIf(!permissionsApply)(
      "checks unlink permissions for private symlinks while keeping ordinary private files",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { stateDir, sharedHome, shadowHome } = yield* prepareLinkedShadow();
          const target = path.join(sharedHome, "auth.lock");
          const link = path.join(shadowHome, "auth.lock");
          const privateFile = path.join(shadowHome, "models_cache.json");
          yield* fs.writeFileString(target, "");
          yield* fs.writeFileString(privateFile, "private");
          const inspect = withMode(shadowHome, 0o555, inspectConfiguredCodexShadowHomes(stateDir));
          expect(yield* inspect).toMatchObject({ status: "ready" });
          yield* fs.symlink(target, link);
          const report = yield* inspect;
          expect(report.status).toBe("not-ready");
          expect(report.instances[0]?.conflicts).toEqual([
            { entryName: "auth.lock", path: link, autoSettle: false },
          ]);
          expect(yield* fs.readLink(link)).toBe(target);
          expect(yield* fs.readFileString(privateFile)).toBe("private");
        }),
    );

    it.effect.skipIf(!permissionsApply)("checks that setup can enumerate the shadow", () =>
      Effect.gen(function* () {
        const { stateDir, shadowHome } = yield* prepareLinkedShadow();
        const report = yield* withMode(
          shadowHome,
          0o300,
          inspectConfiguredCodexShadowHomes(stateDir),
        );
        expect(report.status).toBe("not-ready");
        expect(report.instances[0]?.detail).toContain(shadowHome);
      }),
    );

    it.effect.skipIf(!permissionsApply)(
      "checks removal permissions throughout a replaceable local runtime directory",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { stateDir, shadowHome } = yield* prepareLinkedShadow();
          const entry = path.join(shadowHome, "mcp-oauth-locks");
          const nested = path.join(entry, "nested");
          const lock = path.join(nested, "example.lock");
          yield* fs.remove(entry);
          yield* fs.makeDirectory(nested, { recursive: true });
          yield* fs.writeFileString(lock, "preserve");
          const inspect = inspectConfiguredCodexShadowHomes(stateDir);
          expect(yield* inspect).toMatchObject({ status: "ready" });
          const report = yield* withMode(nested, 0o555, inspect);
          expect(report.status).toBe("not-ready");
          expect(report.instances[0]?.conflicts).toEqual([
            { entryName: "mcp-oauth-locks", path: entry, autoSettle: false },
          ]);
          expect(yield* fs.readFileString(lock)).toBe("preserve");
        }),
    );

    it.effect("is ready when there is no settings file", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-state-" });

        expect(yield* inspectConfiguredCodexShadowHomes(stateDir)).toEqual({
          status: "ready",
          instances: [],
        });
      }),
    );
  });
});
