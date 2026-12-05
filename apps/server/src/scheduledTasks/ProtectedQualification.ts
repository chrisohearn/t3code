import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Digest from "effect/crypto/Digest";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { CommandId, MessageId, ThreadId, type ScheduledTask } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";

interface Descriptor {
  readonly version: "protected-qualification/v1";
  readonly taskId: string;
  readonly publisher: string;
  readonly recipient: string;
  readonly bridgeRoot: string;
  readonly bridgeSha256: string;
}

interface Occurrence {
  readonly taskId: string;
  readonly occurrenceId: string;
  readonly publisher: string;
  readonly recipient: string;
}

interface Delivery {
  readonly clientRequestId: string;
  readonly threadId: string;
  readonly text: string;
}

function readDescriptor(): Descriptor | null {
  const raw = process.env.T3CODE_FORK_PROTECTED_QUALIFICATION;
  if (!raw) return null;
  const value = JSON.parse(raw) as Partial<Descriptor> | null;
  if (
    !value ||
    value.version !== "protected-qualification/v1" ||
    !value.taskId ||
    !value.publisher ||
    !value.recipient ||
    value.publisher === value.recipient ||
    !value.bridgeRoot ||
    !value.bridgeRoot.startsWith("/") ||
    !value.bridgeSha256 ||
    !/^[a-f0-9]{64}$/.test(value.bridgeSha256)
  )
    throw new Error("Invalid installed protected qualification descriptor");
  return value as Descriptor;
}

const encodeBridge = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeBridge = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const bridgeDependencies = Layer.merge(NodeServices.layer, NodeCrypto.layer);

function callBridge(descriptor: Descriptor, input: object) {
  const read = Effect.gen(function* () {
    // Fixed program under the pinned installation. Prompt and queue data are never executable arguments.
    const paths = yield* Path.Path;
    const path = paths.join(descriptor.bridgeRoot, "scripts/protected-qualification-occurrence.ts");
    const fs = yield* FileSystem.FileSystem;
    const digest = yield* Digest.Digest;
    const source = yield* fs.readFile(path);
    const hash = Buffer.from(yield* digest.digest(Digest.sha256, source)).toString("hex");
    if (hash !== descriptor.bridgeSha256)
      return yield* Effect.fail("Installed protected qualification bridge digest changed");
    const payload = yield* encodeBridge(input);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make("/usr/bin/node", [path, payload], {
        cwd: descriptor.bridgeRoot,
        stdin: "ignore",
        stderr: "ignore",
        forceKillAfter: "1 second",
      }),
    );
    const [code, stdout] = yield* Effect.all(
      [child.exitCode, Stream.mkString(Stream.decodeText(child.stdout))],
      { concurrency: 2 },
    );
    if (code !== 0 || stdout.length > 32 * 1024)
      return yield* Effect.fail("Protected qualification bridge failed");
    return yield* decodeBridge(stdout);
  });
  return Effect.runPromise(
    read.pipe(Effect.scoped, Effect.timeout("15 seconds"), Effect.provide(bridgeDependencies)),
  );
}

export const ProtectedQualificationPort = Context.Reference("t3/fork/ProtectedQualificationPort", {
  defaultValue: () => ({ readDescriptor, callBridge }),
});

function delivery(value: unknown, recipient: string): Delivery | null {
  if (!value || typeof value !== "object") return null;
  const result = value as Partial<Delivery>;
  return result.threadId === recipient &&
    typeof result.text === "string" &&
    result.text.length <= 8000 &&
    typeof result.clientRequestId === "string" &&
    /^protected-qualification-[a-f0-9]{64}$/.test(result.clientRequestId)
    ? (result as Delivery)
    : null;
}

export const runProtectedQualification = Effect.fn("ScheduledTaskService.protectedQualification")(
  function* (
    task: ScheduledTask,
    occurrenceId: string,
    management: ThreadManagementService["Service"],
  ) {
    const port = yield* ProtectedQualificationPort;
    const descriptor = yield* Effect.try({ try: port.readDescriptor, catch: String });
    if (
      descriptor === null ||
      task.id !== descriptor.taskId ||
      !task.enabled ||
      task.threadId !== descriptor.publisher ||
      task.schedule.type !== "interval" ||
      task.schedule.everyMs !== 3_600_000
    )
      return;
    const publisher = yield* management.getThreadShell(ThreadId.make(descriptor.publisher));
    if (
      !publisher ||
      publisher.snoozedUntil ||
      publisher.archivedAt ||
      publisher.deletedAt ||
      publisher.settledOverride === "settled"
    )
      return;
    const occurrence: Occurrence = {
      taskId: task.id,
      occurrenceId,
      publisher: descriptor.publisher,
      recipient: descriptor.recipient,
    };
    const invoke = (input: object) =>
      Effect.tryPromise({ try: () => port.callBridge(descriptor, input), catch: String });
    const prepared = yield* invoke({ phase: "prepare", occurrence });
    const action = delivery(prepared, descriptor.recipient);
    if (action === null) return;
    const threadId = ThreadId.make(action.threadId);
    const target = yield* management.getThreadShell(threadId);
    if (!target || target.archivedAt || target.deletedAt || target.settledOverride === "settled")
      return;
    const commandId = CommandId.make(action.clientRequestId);
    const messageId = MessageId.make(
      `message:scheduled-qualification:thread-send:${action.clientRequestId}`,
    );
    const sent = yield* management.sendToThread({
      projectId: target.projectId,
      threadId,
      commandId,
      messageId,
      clientRequestId: action.clientRequestId,
      scheduledTaskId: task.id,
      text: action.text,
      mode: "queue",
      respectSnooze: true,
      attachments: [],
      createdBy: "system",
      creationSource: "server",
    });
    const recorded = yield* invoke({
      phase: "record",
      occurrence,
      clientRequestId: action.clientRequestId,
      messageId: sent.message.id,
      runId: sent.run.id,
      delivery: target.snoozedUntil ? "held" : sent.delivery,
    });
    if (
      !recorded ||
      typeof recorded !== "object" ||
      !("recorded" in recorded) ||
      recorded.recorded !== true
    )
      return yield* Effect.fail("Protected qualification native receipt needs reconciliation");
  },
);
