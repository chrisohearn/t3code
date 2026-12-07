// @effect-diagnostics nodeBuiltinImport:off -- the trust checks need O_NOFOLLOW and fstat on one descriptor.
/**
 * Fork-only, inert unless `T3CODE_DISPATCH_RESERVATION_FILE` is set: pins a reservation occurrence
 * on a run when T3 accepts it, claims it before a cold provider spawn that carries the run's
 * identity, and re-checks it at every spawn and prompt. The launcher gets no secret.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Context from "effect/Context";

const RESERVATION_FILE_ENV = "T3CODE_DISPATCH_RESERVATION_FILE";
const RUN_ID_ENV = "T3CODE_RUN_ID";
const OCCURRENCE_ENV = "T3CODE_DISPATCH_RESERVATION";

/** The reservation file this server binds runs to; undefined leaves every run unbound. */
export const DispatchReservationFile = Context.Reference<string | undefined>(
  "t3/orchestration-v2/DispatchReservationFile",
  { defaultValue: () => process.env[RESERVATION_FILE_ENV] || undefined },
);

const MAX_FILE_BYTES = 4096;
const OCCURRENCE_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
/** The only driver whose launcher receives the binding at spawn. */
export const BINDABLE_DRIVER = "acpRegistry";

export interface Reservation {
  readonly occurrence: string;
  readonly threadId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface Acknowledgement {
  readonly occurrence: string;
  readonly threadId: string;
  readonly runId: string;
  readonly boundAt: number;
}

export type ReadResult<T> =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "present"; readonly value: T };

/** What a run records at acceptance. `occurrence: null` means its status could not be read. */
export interface Pin {
  readonly occurrence: string | null;
}

export const ackPath = (reservationPath: string) => `${reservationPath}.ack`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseInstant = (value: unknown): number | null => {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const parseOccurrence = (value: unknown): string | null =>
  typeof value === "string" && OCCURRENCE_PATTERN.test(value) ? value : null;

const parseId = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= 512 ? value : null;

function decodeReservation(raw: unknown): Reservation | string {
  if (!isRecord(raw) || raw.schema !== 1) return "unsupported schema";
  const occurrence = parseOccurrence(raw.occurrence);
  const threadId = parseId(raw.threadId);
  const issuedAt = parseInstant(raw.issuedAt);
  const expiresAt = parseInstant(raw.expiresAt);
  if (occurrence === null) return "invalid occurrence";
  if (threadId === null) return "invalid threadId";
  if (issuedAt === null || expiresAt === null) return "invalid instants";
  if (expiresAt <= issuedAt) return "expiresAt is not after issuedAt";
  return { occurrence, threadId, issuedAt, expiresAt };
}

function decodeAcknowledgement(raw: unknown): Acknowledgement | string {
  if (!isRecord(raw) || raw.schema !== 1) return "unsupported schema";
  const occurrence = parseOccurrence(raw.occurrence);
  const threadId = parseId(raw.threadId);
  const runId = parseId(raw.runId);
  const boundAt = parseInstant(raw.boundAt);
  if (occurrence === null || threadId === null || runId === null || boundAt === null) {
    return "invalid acknowledgement";
  }
  return { occurrence, threadId, runId, boundAt };
}

/**
 * Reads a small JSON file only if this user owns it, it is a regular file (no symlink), and no
 * one else can write it. Anything else is invalid, never trusted.
 */
function readTrustedJson(path: string): ReadResult<unknown> {
  let fd: number;
  try {
    fd = NodeFS.openSync(path, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { kind: "absent" } : { kind: "invalid", reason: `open ${code}` };
  }
  try {
    const stat = NodeFS.fstatSync(fd);
    if (!stat.isFile()) return { kind: "invalid", reason: "not a regular file" };
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) return { kind: "invalid", reason: "foreign owner" };
    if ((stat.mode & 0o022) !== 0) return { kind: "invalid", reason: "group or world writable" };
    if (stat.size > MAX_FILE_BYTES) return { kind: "invalid", reason: "too large" };
    const text = NodeFS.readFileSync(fd, "utf8");
    try {
      return { kind: "present", value: JSON.parse(text) as unknown };
    } catch {
      return { kind: "invalid", reason: "malformed JSON" };
    }
  } finally {
    NodeFS.closeSync(fd);
  }
}

export function readReservation(path: string): ReadResult<Reservation> {
  const raw = readTrustedJson(path);
  if (raw.kind !== "present") return raw;
  const decoded = decodeReservation(raw.value);
  return typeof decoded === "string"
    ? { kind: "invalid", reason: decoded }
    : { kind: "present", value: decoded };
}

export function readAcknowledgement(path: string): ReadResult<Acknowledgement> {
  const raw = readTrustedJson(path);
  if (raw.kind !== "present") return raw;
  const decoded = decodeAcknowledgement(raw.value);
  return typeof decoded === "string"
    ? { kind: "invalid", reason: decoded }
    : { kind: "present", value: decoded };
}

/**
 * The pin a newly accepted run records. Undefined leaves it unbound: no reservation, or one for
 * another thread. An unreadable file pins `null`, which a bindable driver refuses to start.
 */
export function pinAtAcceptance(input: {
  readonly reservation: ReadResult<Reservation>;
  readonly threadId: string;
  readonly now: number;
}): Pin | undefined {
  const { reservation } = input;
  if (reservation.kind === "absent") return undefined;
  if (reservation.kind === "invalid") return { occurrence: null };
  const held = reservation.value;
  if (held.threadId !== input.threadId) return undefined;
  if (input.now < held.issuedAt || input.now >= held.expiresAt) return undefined;
  return { occurrence: held.occurrence };
}

export type StartDecision =
  | { readonly kind: "unbound" }
  | { readonly kind: "refuse"; readonly reason: string }
  | { readonly kind: "bind"; readonly occurrence: string };

/**
 * Whether a run about to open its provider session may start, and with which binding. Pure:
 * every input is read before the call.
 */
export function decideStart(input: {
  readonly pin: Pin | undefined;
  readonly reservation: ReadResult<Reservation>;
  readonly threadId: string;
  readonly driver: string;
  readonly sessionLive: boolean;
  readonly now: number;
}): StartDecision {
  const { pin } = input;
  if (pin === undefined) return { kind: "unbound" };
  // Only a driver that can carry the binding is in scope; others never present it.
  if (pin.occurrence === null) {
    return input.driver === BINDABLE_DRIVER
      ? { kind: "refuse", reason: "the reservation could not be read when the run was accepted" }
      : { kind: "unbound" };
  }
  if (input.driver !== BINDABLE_DRIVER) {
    return { kind: "refuse", reason: `driver ${input.driver} cannot carry the binding` };
  }
  const check = currentFor(input.reservation, pin.occurrence, input.threadId, input.now);
  if (check !== null) return { kind: "refuse", reason: check };
  // The launcher reads the binding only when it starts, so a running process cannot carry it.
  if (input.sessionLive) {
    return { kind: "refuse", reason: "a provider session is already running for this thread" };
  }
  return { kind: "bind", occurrence: pin.occurrence };
}

/** Null when the file still holds this unexpired occurrence for this thread, else why not. */
function currentFor(
  reservation: ReadResult<Reservation>,
  occurrence: string,
  threadId: string,
  now: number,
): string | null {
  if (reservation.kind === "absent") return "the reservation is gone";
  if (reservation.kind === "invalid") return "the reservation is unreadable";
  const held = reservation.value;
  if (held.occurrence !== occurrence) return "the reservation was replaced";
  if (held.threadId !== threadId) return "the reservation names another thread";
  if (now >= held.expiresAt) return "the reservation expired";
  return null;
}

export type ClaimResult =
  | { readonly kind: "bound" }
  | { readonly kind: "refuse"; readonly reason: string };

/**
 * Claims the occurrence for one run. Only the file's current occurrence can be claimed, and
 * creation is exclusive: link() fails when the target exists, so of two runs racing for one
 * occurrence only one wins. A claim left from an earlier occurrence is replaced; one naming another
 * run for this occurrence refuses this run.
 */
let claimSequence = 0;

export function claim(
  reservationPath: string,
  ack: Omit<Acknowledgement, "boundAt"> & { readonly boundAt: string },
): ClaimResult {
  const current = readReservation(reservationPath);
  if (current.kind !== "present" || current.value.occurrence !== ack.occurrence) {
    return { kind: "refuse", reason: "the reservation was replaced" };
  }
  const target = ackPath(reservationPath);
  const existing = readAcknowledgement(target);
  if (existing.kind === "invalid") return { kind: "refuse", reason: "acknowledgement unreadable" };
  if (existing.kind === "present") {
    if (existing.value.occurrence === ack.occurrence) {
      return existing.value.runId === ack.runId
        ? { kind: "bound" }
        : { kind: "refuse", reason: "the reservation is already bound to another run" };
    }
    try {
      NodeFS.unlinkSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return { kind: "refuse", reason: "a stale acknowledgement could not be replaced" };
      }
    }
  }
  const body = `${JSON.stringify({
    schema: 1,
    occurrence: ack.occurrence,
    threadId: ack.threadId,
    runId: ack.runId,
    boundAt: ack.boundAt,
  })}\n`;
  const temporary = NodePath.join(
    NodePath.dirname(target),
    `.${NodePath.basename(target)}.${process.pid}.${++claimSequence}.tmp`,
  );
  try {
    NodeFS.writeFileSync(temporary, body, { mode: 0o600, flag: "wx" });
    NodeFS.linkSync(temporary, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const winner = readAcknowledgement(target);
      return winner.kind === "present" &&
        winner.value.occurrence === ack.occurrence &&
        winner.value.runId === ack.runId
        ? { kind: "bound" }
        : { kind: "refuse", reason: "the reservation is already bound to another run" };
    }
    return { kind: "refuse", reason: "the acknowledgement could not be written" };
  } finally {
    try {
      NodeFS.unlinkSync(temporary);
    } catch {
      // Already gone, or never created.
    }
  }
  return { kind: "bound" };
}

/** The environment the provider launcher receives for a bound run. */
export const launchEnvironment = (runId: string, occurrence: string) => ({
  [RUN_ID_ENV]: runId,
  [OCCURRENCE_ENV]: occurrence,
});

/**
 * Null when the bound run may still reach its provider: the file holds the same unexpired
 * occurrence for this thread and the acknowledgement still names this run. Otherwise why not.
 */
export function stillBound(input: {
  readonly reservationPath: string;
  readonly occurrence: string;
  readonly threadId: string;
  readonly runId: string;
  readonly now: number;
}): string | null {
  const check = currentFor(
    readReservation(input.reservationPath),
    input.occurrence,
    input.threadId,
    input.now,
  );
  if (check !== null) return check;
  const ack = readAcknowledgement(ackPath(input.reservationPath));
  return ack.kind === "present" &&
    ack.value.occurrence === input.occurrence &&
    ack.value.runId === input.runId
    ? null
    : "the reservation is no longer bound to this run";
}
