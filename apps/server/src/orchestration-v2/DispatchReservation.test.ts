// @effect-diagnostics nodeBuiltinImport:off -- fixtures write reservation files with exact modes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import * as DispatchReservation from "./DispatchReservation.ts";

const issuedAtIso = "2026-12-07T10:00:00.000Z";
const expiresAtIso = "2026-12-07T11:00:00.000Z";
const duringIso = "2026-12-07T10:30:00.000Z";
const issuedAt = Date.parse(issuedAtIso);
const expiresAt = Date.parse(expiresAtIso);
const during = Date.parse(duringIso);
const threadId = "thread-reserved";

let directory: string;
let reservationPath: string;

const writeReservation = (
  occurrence: string,
  overrides: Record<string, unknown> = {},
  mode = 0o600,
) => {
  const temporary = `${reservationPath}.writing`;
  NodeFS.writeFileSync(
    temporary,
    JSON.stringify({
      schema: 1,
      occurrence,
      threadId,
      issuedAt: issuedAtIso,
      expiresAt: expiresAtIso,
      ...overrides,
    }),
    { mode },
  );
  NodeFS.chmodSync(temporary, mode);
  NodeFS.renameSync(temporary, reservationPath);
};

const read = () => DispatchReservation.readReservation(reservationPath);

const claimFor = (occurrence: string, runId: string) =>
  DispatchReservation.claim(reservationPath, {
    occurrence,
    threadId,
    runId,
    boundAt: duringIso,
  });

const startFor = (
  pin: DispatchReservation.Pin | undefined,
  overrides: Partial<Parameters<typeof DispatchReservation.decideStart>[0]> = {},
) =>
  DispatchReservation.decideStart({
    pin,
    reservation: read(),
    threadId,
    driver: DispatchReservation.BINDABLE_DRIVER,
    sessionLive: false,
    now: during,
    ...overrides,
  });

beforeEach(() => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "dispatch-reservation-"));
  reservationPath = NodePath.join(directory, "reservation.json");
});

afterEach(() => {
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

describe("reading a reservation", () => {
  it("trusts only a private regular file of this user with the expected schema", () => {
    expect(read()).toEqual({ kind: "absent" });
    writeReservation("occ-a");
    expect(read()).toMatchObject({ kind: "present", value: { occurrence: "occ-a", threadId } });

    writeReservation("occ-a", {}, 0o620);
    expect(read()).toEqual({ kind: "invalid", reason: "group or world writable" });

    writeReservation("occ-a", { schema: 2 });
    expect(read()).toEqual({ kind: "invalid", reason: "unsupported schema" });

    writeReservation("occ a");
    expect(read()).toEqual({ kind: "invalid", reason: "invalid occurrence" });

    const target = NodePath.join(directory, "elsewhere.json");
    NodeFS.renameSync(reservationPath, target);
    NodeFS.symlinkSync(target, reservationPath);
    expect(read().kind).toBe("invalid");
  });
});

describe("pinning at acceptance", () => {
  it("pins only the reserved thread, and records an unreadable file as uncertain", () => {
    const pin = (now = during, thread = threadId) =>
      DispatchReservation.pinAtAcceptance({ reservation: read(), threadId: thread, now });
    expect(pin()).toBeUndefined();
    writeReservation("occ-a");
    expect(pin()).toEqual({ occurrence: "occ-a" });
    expect(pin(during, "thread-other")).toBeUndefined();
    expect(pin(expiresAt)).toBeUndefined();
    expect(pin(issuedAt - 1)).toBeUndefined();
    writeReservation("occ-a", {}, 0o666);
    expect(pin()).toEqual({ occurrence: null });
  });
});

describe("deciding a start", () => {
  it("leaves an unbound run alone and refuses a stale run after replacement", () => {
    writeReservation("occ-a");
    expect(startFor(undefined)).toEqual({ kind: "unbound" });
    expect(startFor({ occurrence: "occ-a" })).toEqual({ kind: "bind", occurrence: "occ-a" });
    // B is issued in the same instant A's run was accepted: the pin, not a timestamp, decides.
    writeReservation("occ-b");
    expect(startFor({ occurrence: "occ-a" })).toEqual({
      kind: "refuse",
      reason: "the reservation was replaced",
    });
    expect(startFor({ occurrence: "occ-b" })).toEqual({ kind: "bind", occurrence: "occ-b" });
  });

  it("fails closed when the reservation is gone, expired, uncertain, warm or on another driver", () => {
    expect(startFor({ occurrence: "occ-a" })).toEqual({
      kind: "refuse",
      reason: "the reservation is gone",
    });
    writeReservation("occ-a");
    expect(startFor({ occurrence: "occ-a" }, { now: expiresAt })).toMatchObject({
      kind: "refuse",
    });
    expect(startFor({ occurrence: "occ-a" }, { sessionLive: true })).toMatchObject({
      kind: "refuse",
    });
    expect(startFor({ occurrence: "occ-a" }, { driver: "codex" })).toMatchObject({
      kind: "refuse",
    });
    expect(startFor({ occurrence: null })).toMatchObject({ kind: "refuse" });
    // An uncertain pin only matters to a driver that could carry the binding.
    expect(startFor({ occurrence: null }, { driver: "codex" })).toEqual({ kind: "unbound" });
  });
});

describe("claiming an occurrence", () => {
  it("binds one run per occurrence and replaces only an earlier occurrence's claim", () => {
    writeReservation("occ-a");
    expect(claimFor("occ-a", "run-1")).toEqual({ kind: "bound" });
    expect(claimFor("occ-a", "run-1")).toEqual({ kind: "bound" });
    expect(claimFor("occ-a", "run-2")).toMatchObject({ kind: "refuse" });
    const ack = DispatchReservation.readAcknowledgement(
      DispatchReservation.ackPath(reservationPath),
    );
    expect(ack).toMatchObject({ kind: "present", value: { occurrence: "occ-a", runId: "run-1" } });
    expect(NodeFS.statSync(DispatchReservation.ackPath(reservationPath)).mode & 0o777).toBe(0o600);

    writeReservation("occ-b");
    expect(claimFor("occ-b", "run-2")).toEqual({ kind: "bound" });
    expect(claimFor("occ-a", "run-1")).toMatchObject({ kind: "refuse" });
  });

  it("lets only one of two concurrent claimants win", () => {
    writeReservation("occ-a");
    // Both claimants read no acknowledgement; the loser's link finds the winner's file.
    const target = DispatchReservation.ackPath(reservationPath);
    NodeFS.writeFileSync(
      target,
      JSON.stringify({
        schema: 1,
        occurrence: "occ-a",
        threadId,
        runId: "run-winner",
        boundAt: duringIso,
      }),
      { mode: 0o600 },
    );
    expect(claimFor("occ-a", "run-loser")).toEqual({
      kind: "refuse",
      reason: "the reservation is already bound to another run",
    });
    const results = ["run-1", "run-2", "run-3"].map((runId) => {
      NodeFS.rmSync(target, { force: true });
      return claimFor("occ-a", runId);
    });
    expect(results.every((result) => result.kind === "bound")).toBe(true);
    expect(claimFor("occ-a", "run-1")).toMatchObject({ kind: "refuse" });
    expect(NodeFS.readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("checking a bound run before it reaches the provider", () => {
  const stillBound = (runId = "run-1", occurrence = "occ-a") =>
    DispatchReservation.stillBound({ reservationPath, occurrence, threadId, runId, now: during });

  it("holds only while the same occurrence is current and claimed by this run", () => {
    writeReservation("occ-a");
    expect(claimFor("occ-a", "run-1")).toEqual({ kind: "bound" });
    expect(stillBound()).toBeNull();
    expect(stillBound("run-2")).toBe("the reservation is no longer bound to this run");

    // Replaced while the bound process restarts or before its prompt is written.
    writeReservation("occ-b");
    expect(stillBound()).toBe("the reservation was replaced");

    // The file is lost after binding.
    NodeFS.rmSync(reservationPath);
    expect(stillBound()).toBe("the reservation is gone");
  });

  it("gives the launcher only the run id and the occurrence", () => {
    expect(DispatchReservation.launchEnvironment("run-1", "occ-a")).toEqual({
      T3CODE_RUN_ID: "run-1",
      T3CODE_DISPATCH_RESERVATION: "occ-a",
    });
  });
});
