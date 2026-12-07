// @effect-diagnostics nodeBuiltinImport:off - Synchronous marker reads keep the test clock deterministic.
import * as NodeSqlite from "node:sqlite";
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";

const withTempHome = <A, E>(
  run: (
    userdata: string,
  ) => Effect.Effect<
    A,
    E,
    DesktopEnvironment.DesktopEnvironment | FileSystem.FileSystem | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-home-owner-" });
    yield* fs.makeDirectory(`${home}/userdata`, { recursive: true });
    return yield* run(`${home}/userdata`).pipe(
      Effect.provide(
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: home,
          platform: "linux",
          processArch: "x64",
          appVersion: "0.0.0",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: home })),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

describe("DesktopHomeOwner.awaitHomeOwnershipRelease", () => {
  it.effect("waits for a shutting-down owner to release the lock, then gives up", () =>
    withTempHome((userdata) =>
      Effect.gen(function* () {
        assert.isTrue(yield* DesktopHomeOwner.awaitHomeOwnershipRelease());

        const fs = yield* FileSystem.FileSystem;
        // Synchronous marker reads keep the test clock from advancing while filesystem I/O is pending.
        const ownershipCheck = DesktopHomeOwner.awaitHomeOwnershipRelease().pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (path) =>
              Effect.sync(() => {
                try {
                  return NodeFS.readFileSync(path, "utf8");
                } catch {
                  return "";
                }
              }),
            remove: (path) => Effect.sync(() => NodeFS.rmSync(path, { force: true })),
          }),
        );
        const lock = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        lock.exec("BEGIN EXCLUSIVE;");
        assert.isFalse(yield* ownershipCheck);
        yield* fs.writeFileString(
          `${userdata}/server-runtime.json`,
          JSON.stringify({ pid: process.pid, port: 3790 }),
        );
        yield* DesktopHomeOwner.prepareHomeOwnerRelaunch();
        const released = yield* Effect.forkChild(ownershipCheck);
        yield* TestClock.adjust("5 seconds");
        lock.close();
        yield* TestClock.adjust("1 second");
        assert.isTrue(yield* Fiber.join(released));

        const held = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        held.exec("BEGIN EXCLUSIVE;");
        yield* DesktopHomeOwner.prepareHomeOwnerRelaunch();
        const owned = yield* Effect.forkChild(ownershipCheck);
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* Fiber.join(owned));
        held.close();
        const later = new NodeSqlite.DatabaseSync(`${userdata}/server-owner.sqlite`);
        later.exec("BEGIN EXCLUSIVE;");
        yield* DesktopHomeOwner.prepareHomeOwnerRelaunch();
        yield* TestClock.adjust("2 minutes");
        assert.isFalse(yield* ownershipCheck);
        // A stale marker is consumed, so a subsequent normal launch cannot inherit it.
        assert.isFalse(yield* ownershipCheck);
        later.close();
      }),
    ),
  );
});
