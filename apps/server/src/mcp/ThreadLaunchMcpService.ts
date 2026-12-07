import * as ThreadNotifications from "./ThreadNotifications.ts";
import { McpThreadNotify, McpThreadNotifyResult } from "@t3tools/contracts";
import {
  CommandId,
  MessageId,
  ThreadId,
  OrchestratorMcpFailure,
  ProjectId,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { OrchestratorRuntimeModeAboveCeilingError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import { outputRequestProblem } from "../orchestration-v2/runOutput.ts";
import { validateModelOptions } from "./OrchestratorMcpService.ts";
import * as Claims from "../orchestration-v2/AttachmentClaims.ts";
import { temporaryFolderWarning } from "../project/temporaryFolder.ts";
import * as Project from "../project/ProjectService.ts";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DateTime from "effect/DateTime";
import { modelSelectionWithoutUltracode } from "@t3tools/shared/model";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
  selectedModelDescriptors,
} from "./delegatedTaskModes.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { requireAdvertisedModel, withWorkspaceModels } from "./providerModels.ts";

import { newCommandId, readCaller, resolveProjectId, unavailable } from "./threadAccess.ts";

import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as McpClientThreads from "../persistence/McpClientThreads.ts";
import * as LaunchPresets from "../persistence/LaunchPresets.ts";
import * as ThreadRoles from "../persistence/ThreadRoles.ts";
import { McpAttachmentInput } from "./toolkits/attachment/input.ts";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpEnvironmentTarget,
  TrimmedNonEmptyString,
  ModelSelection,
  RuntimeMode,
  ProviderInteractionMode,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2WorkflowOrigin,
  type TaskFolderError,
  T3_PROJECT_FILE_NAME,
  LaunchPresetName,
  StandingRole,
  composeStandingRole,
  RunId,
  OrchestrationV2RunStatus,
  type ServerProvider,
  type OrchestrationV2LinkOrigin,
} from "@t3tools/contracts";

const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);

export const launchInput = Schema.Struct({
  notify: Schema.optional(McpThreadNotify),
  environmentId: OrchestratorMcpEnvironmentTarget,
  projectId: Schema.optional(ProjectId),
  scratch: Schema.optional(
    Schema.Boolean.annotate({
      description: "No project: a new Scratch folder. Not with `projectId` or `workspaceStrategy`.",
    }),
  ),
  title: TrimmedNonEmptyString,
  generateTitle: Schema.optional(Schema.Boolean),
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  workspaceStrategy: Schema.optional(
    OrchestrationV2ThreadLaunchWorkspaceStrategy.annotate({
      description:
        "'worktree': new checkout from `baseRef`. Honor a requested base. Otherwise, independent work uses the default branch as `remote/branch` (e.g. `origin/main`) with `startFromOrigin: true`; with no remote, use the local default branch. Required unpublished commits and dependent or stacked work use their local base with `startFromOrigin: false`. 'existing_worktree': bind `worktreePath`, a project worktree. 'root': project checkout, the default, not your worktree. Uncommitted edits are not copied.",
    }),
  ),
  message: Schema.optional(
    Schema.String.check(Schema.isMaxLength(120000)).annotate({
      description: "First prompt. Omit it and `attachments` for idle.",
    }),
  ),
  outputSchema: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  attachments: Schema.optional(Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8))),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  preset: Schema.optional(
    LaunchPresetName.annotate({ description: "A `t3_preset` name; explicit fields win." }),
  ),
  standingRole: Schema.optional(StandingRole),
  /** Set by a linked environment launching its agent's delegated task here; ignored otherwise. */
  delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  /** Set by a linked environment whose workflow run this thread is a step of; ignored otherwise. */
  workflowRun: Schema.optional(OrchestrationV2WorkflowOrigin),
});
export const launchResult = Schema.Struct({
  notify: Schema.optional(McpThreadNotifyResult),
  threadId: ThreadId,
  link: Schema.optional(Schema.String),
  projectId: ProjectId,
  modelSelection: ModelSelection,
  runId: Schema.NullOr(RunId),
  status: Schema.NullOr(OrchestrationV2RunStatus),
  warning: Schema.optional(Schema.String),
});
function worktreeCheckHint(
  error:
    | ThreadLaunch.ThreadLaunchBaseRefError
    | ThreadLaunch.ThreadLaunchBranchExistsError
    | ThreadLaunch.ThreadLaunchBranchConflictError
    | ThreadLaunch.ThreadLaunchNotRepositoryError
    | ThreadLaunch.ThreadLaunchRepositoryUnusableError
    | TaskFolderError,
  strategy: { readonly startFromOrigin?: boolean | undefined },
) {
  if (error._tag === "TaskFolderError")
    return "Pass `repositories` paths from the project's tracked Git folders.";
  if (error._tag === "ThreadLaunchRepositoryUnusableError")
    return `Fix the repository's Git configuration, or use workspaceStrategy: {type: "root"}.`;
  if (error._tag === "ThreadLaunchNotRepositoryError")
    return `Use workspaceStrategy: {type: "root"}, or pass the projectId of a Git repository.`;
  if (error._tag === "ThreadLaunchBranchExistsError")
    return "Pass a branch name that does not exist yet, or omit branch to get a generated name.";
  if (error._tag === "ThreadLaunchBranchConflictError") {
    const sibling = error.branch.replaceAll("/", "-");
    return `Use a name that does not nest under or contain an existing branch${
      sibling === error.branch ? "" : `, such as "${sibling}"`
    }.`;
  }
  return `Pass a branch, tag, or commit that exists there${
    strategy.startFromOrigin === true
      ? "; no remote of the project has it either."
      : ", or set startFromOrigin:true if it exists only on a remote."
  }`;
}

/** Require project worktrees and keep the path Git registered on the created thread. */
const assertProjectWorktree = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path));
  const worktrees = yield* git
    .listWorktreePaths(workspaceRoot)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const requested = yield* real(worktreePath);
  for (const registered of worktrees) {
    if ((yield* real(registered)) === requested) return registered;
  }
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "worktreePath must be one of the project's git worktrees. t3_worktree_list shows them.",
  });
});

/** The composer falls back to the project's t3.json when no setting picks the mode. */
const projectFileThreadEnvMode = Effect.fn("mcp.projectFileThreadEnvMode")(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const contents = yield* fileSystem
    .readFileString(`${workspaceRoot}/${T3_PROJECT_FILE_NAME}`)
    .pipe(Effect.orElseSucceed(() => null));
  return resolveProjectFileBackedSetting(
    "defaultThreadEnvMode",
    null,
    contents === null ? null : parseT3ProjectFile(contents),
  ).value;
});

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

/** Branches from the checkout's current branch, as the composer does; a checkout with no commit or a detached HEAD stays shared. */
const defaultWorktreeStrategy = Effect.fn("mcp.defaultWorktreeStrategy")(function* (
  workspaceRoot: string,
): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
  OrchestratorMcpFailure,
  GitVcsDriver.GitVcsDriver
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const unreadable = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Could not read the project's current branch for the new worktree. No thread was created. Retry, or pass workspaceStrategy.",
  });
  const commit = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (commit?.exitCode === 1 || (commit !== null && NON_REPOSITORY_FATAL.test(commit.stderr)))
    return undefined;
  if (commit?.exitCode !== 0) return yield* unreadable;
  const head = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (head?.exitCode === 1) return undefined;
  const branch = head?.exitCode === 0 ? head.stdout.trim() : "";
  if (branch.length === 0) return yield* unreadable;
  return { type: "worktree" as const, baseRef: branch };
});

/** A fixed-length id, so a long key fits in the scratch folder name derived from it. */
const launchCommandId = Effect.fn("mcp.launchCommandId")(function* (
  namespace: string,
  key: string,
) {
  const crypto = yield* Digest.Digest;
  // @effect-diagnostics-next-line globalJsonInEffect:off - a JSON pair keeps the caller apart from the key.
  const bytes = new TextEncoder().encode(JSON.stringify([namespace, key]));
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return CommandId.make(`mcp:launch:${Hex.encode(digest)}`);
});

const launch = Effect.fn("ThreadLaunchMcpService.launch")(
  (
    input: typeof launchInput.Type,
    {
      runtimeMode,
      interactionMode,
      linkOrigin,
    }: {
      runtimeMode: RuntimeMode;
      interactionMode: ProviderInteractionMode;
      linkOrigin?: OrchestrationV2LinkOrigin | undefined;
    },
  ) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const context = yield* readCaller();
      const { caller } = context;
      // A retry with the same key replays the first launch: the ids derive
      // from the caller and the key, and the launch service replays a
      // command it already accepted.
      const commandId =
        input.clientRequestId === undefined
          ? yield* newCommandId()
          : yield* launchCommandId(scope.requestNamespace, input.clientRequestId);
      const threadId = ThreadId.make(commandId);
      const messageId = MessageId.make(commandId);
      const attachments = input.attachments ?? [];
      if (input.generateTitle === true && !input.message?.trim() && attachments.length === 0)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Title generation requires a message or attachments. No thread was created.",
        });
      const schemaProblem =
        input.outputSchema === undefined
          ? null
          : outputRequestProblem(input.outputSchema, {
              text: input.message ?? "",
              attachments: input.attachments,
            });
      if (schemaProblem !== null || (input.outputSchema !== undefined && !input.message?.trim()))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: schemaProblem ?? "outputSchema needs a message that asks for the result.",
        });
      if (attachments.some((attachment) => !Claims.attachmentIsPendingUpload(attachment)))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A new thread accepts only pending attachment uploads.",
        });
      if (
        input.scratch === true &&
        (input.projectId !== undefined || input.workspaceStrategy !== undefined)
      )
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "scratch:true picks its own project and folder; omit projectId and workspaceStrategy.",
        });
      const projectId =
        input.scratch === true
          ? (yield* ManagedProjectFolders.ManagedProjectFolders.pipe(
              Effect.flatMap((folders) => folders.ensureScratchProject),
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            )).projectId
          : yield* resolveProjectId(context, input.projectId);
      // A retry of an accepted launch replays it: it keeps the model it started
      // with and skips the checks only a new launch needs, which the project
      // may no longer pass, such as a base branch deleted since.
      const launched =
        input.clientRequestId === undefined
          ? null
          : yield* context.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
      const launchedModel =
        launched === null || launched.deletedAt !== null ? undefined : launched.modelSelection;
      const replaying = launchedModel !== undefined;
      if (launched !== null && replaying && launched.projectId !== projectId)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A launch retry must use the original project.",
        });
      const preset =
        input.preset === undefined || replaying
          ? undefined
          : yield* (yield* LaunchPresets.LaunchPresets).get(input.preset);
      // Explicit fields win. A scratch launch has no checkout to choose.
      let workspaceStrategy =
        input.workspaceStrategy ?? (input.scratch === true ? undefined : preset?.workspaceStrategy);
      const requestedModel = input.modelSelection ?? preset?.modelSelection;
      let validatedModelSelection = requestedModel;
      const presetMode = input.runtimeMode === undefined ? preset?.runtimeMode : undefined;
      const project =
        replaying && workspaceStrategy?.type !== "existing_worktree"
          ? undefined
          : yield* Project.ProjectService.pipe(
              Effect.flatMap((projects) => projects.getById(projectId)),
              Effect.mapError(unavailable),
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "invalid_request",
                        message: "The project was not found.",
                      }),
                    ),
                  onSome: Effect.succeed,
                }),
              ),
            );
      if (project !== undefined && workspaceStrategy?.type === "existing_worktree") {
        const worktreePath = yield* assertProjectWorktree(
          project.workspaceRoot,
          workspaceStrategy.worktreePath,
        );
        workspaceStrategy = { ...workspaceStrategy, worktreePath };
      }
      if (!replaying && requestedModel !== undefined) {
        const { instanceId, model } = requestedModel;
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const cwd =
          workspaceStrategy?.type === "existing_worktree"
            ? workspaceStrategy.worktreePath
            : project?.workspaceRoot;
        const validateSelection = Effect.fn("ThreadLaunchMcpService.validateModelSelection")(
          function* (providers: ReadonlyArray<ServerProvider>) {
            const provider = withWorkspaceModels(providers, cwd).find(
              (candidate) => candidate.instanceId === instanceId,
            );
            yield* refuseAgentModePick({
              callerRuntimeMode: context.limits.runtimeMode,
              picked: requestedModel.options,
              descriptors: providerOptionDescriptors(provider),
              held:
                caller?.modelSelection.instanceId === instanceId
                  ? caller.modelSelection.options
                  : undefined,
            });
            if (provider === undefined) return requestedModel;
            yield* requireAdvertisedModel(provider, model);
            const options = yield* validateModelOptions(provider, model, requestedModel.options);
            return options === undefined || options === requestedModel.options
              ? requestedModel
              : { ...requestedModel, options };
          },
        );
        const checked = validateSelection(yield* registry.getProviders);
        validatedModelSelection = yield* cwd === undefined
          ? checked
          : checked.pipe(
              Effect.catchIf(
                (error) => error.code === "model_unavailable",
                () =>
                  Project.ProjectService.pipe(
                    Effect.flatMap((projects) => projects.workspaceScanDirectory(cwd)),
                    Effect.flatMap((scanCwd) =>
                      registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
                    ),
                    Effect.flatMap(validateSelection),
                  ),
              ),
            );
      }
      const projectSettings =
        project === undefined
          ? undefined
          : yield* ServerSettings.ServerSettingsService.pipe(
              Effect.flatMap((settings) => settings.getSettings),
              Effect.mapError(unavailable),
              Effect.map(
                (settings) => resolveProjectSettings(settings, projectId, project).settings,
              ),
            );
      // An omitted startFromOrigin follows the new-worktree setting, as the composer and
      // t3_worktree_handoff do. Otherwise a stale local branch silently becomes the base.
      const requestedStrategy =
        workspaceStrategy === undefined &&
        caller === undefined &&
        project !== undefined &&
        projectSettings !== undefined &&
        (projectSettings.defaultThreadEnvMode ??
          (yield* projectFileThreadEnvMode(project.workspaceRoot))) === "worktree"
          ? yield* defaultWorktreeStrategy(project.workspaceRoot)
          : workspaceStrategy;
      const strategy =
        projectSettings !== undefined &&
        requestedStrategy?.type === "worktree" &&
        requestedStrategy.startFromOrigin === undefined
          ? {
              ...requestedStrategy,
              startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
            }
          : requestedStrategy;
      // Reject unresolved base refs and blocked branch names before accepting a launch; worktree provisioning happens later.
      if (!replaying && strategy?.type === "worktree")
        yield* ThreadLaunch.ThreadLaunchService.pipe(
          Effect.flatMap((launches) =>
            launches.checkWorktreeBase({ projectId, workspaceStrategy: strategy }),
          ),
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `${error.message} No thread was created. ${worktreeCheckHint(error, strategy)}`,
              }),
          ),
        );
      // A caller outside a thread has nothing to inherit, so it starts with the
      // project's effective defaults, as the composer does. Its mode stays
      // within the ceiling it was approved with.
      const projectDefaults = caller === undefined ? projectSettings : undefined;
      const modelSelection =
        validatedModelSelection ??
        launchedModel ??
        (caller &&
          modelSelectionWithoutUltracode(
            caller.modelSelection,
            selectedModelDescriptors(
              yield* ProviderRegistry.ProviderRegistry.pipe(
                Effect.flatMap((registry) => registry.getProviders),
              ),
              caller.modelSelection,
            ),
          )) ??
        (projectDefaults
          ? resolveNewThreadModelSelection({
              defaultSelection: projectDefaults.defaultModelSelection,
              fallbackSelection: projectDefaults.fallbackModelSelection,
              providers: yield* ProviderRegistry.ProviderRegistry.pipe(
                Effect.flatMap((registry) => registry.getProviders),
              ),
              settings: projectDefaults,
              projectId,
              now: DateTime.toEpochMillis(yield* DateTime.now),
            }).selection
          : null) ??
        undefined;
      if (modelSelection === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
        });
      let startedRuntimeMode =
        projectDefaults !== undefined && input.runtimeMode === undefined && presetMode === undefined
          ? yield* resolveRuntimeMode(runtimeMode, projectDefaults.defaultRuntimeMode).pipe(
              Effect.orElseSucceed(() => runtimeMode),
            )
          : runtimeMode;
      if (!replaying) {
        const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        // A preset's mode counts as asked for, so it is held to the caller's own mode.
        startedRuntimeMode = yield* resolveRuntimeMode(
          presetMode === undefined ? startedRuntimeMode : runtimeMode,
          input.runtimeMode ?? presetMode,
          {
            modelSelection,
            supportedRuntimeModes: providers.find(
              (provider) => provider.instanceId === modelSelection.instanceId,
            )?.supportedRuntimeModes,
          },
        );
      }
      const notification = yield* ThreadNotifications.prepare(input.notify);
      // The first turn starts when the launch commits, so the role is stored before it.
      const standingRole = composeStandingRole({
        standingRole: input.standingRole ?? preset?.standingRole,
        doneFormat: preset?.doneFormat,
      });
      const roles = standingRole === undefined ? undefined : yield* ThreadRoles.ThreadRoles;
      const roleOwner = McpInvocationContext.actorLabel(scope);
      if (roles !== undefined && !replaying) yield* roles.set(threadId, standingRole!, roleOwner);
      const result = yield* ThreadMessageIntake.launchThread({
        commandId,
        threadId,
        projectId,
        title: input.title,
        ...(input.generateTitle === undefined ? {} : { generateTitle: input.generateTitle }),
        ...(input.generateTitle === true ? {} : { titleRenamed: true }),
        modelSelection,
        runtimeMode: startedRuntimeMode,
        interactionMode,
        // A new thread inherits the caller's current tool selections.
        ...(caller?.toolOverrides === undefined ? {} : { toolOverrides: caller.toolOverrides }),
        workspaceStrategy: strategy ?? { type: "root" },
        ...(!input.message?.trim() && attachments.length === 0
          ? {}
          : {
              initialMessage: {
                ...(input.clientRequestId === undefined
                  ? {}
                  : { clientRequestId: input.clientRequestId }),
                messageId,
                ...(caller === undefined ? {} : { senderThreadId: caller.id }),
                ...McpInvocationContext.messageSenderFor(scope),
                text: input.message ?? "",
                attachments,
                ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
              },
            }),
        createdBy: "agent",
        creationSource: "mcp",
        ...(linkOrigin === undefined ? {} : { linkOrigin }),
        // Kept only alongside linkOrigin: thread.create drops it otherwise.
        ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
        ...(input.workflowRun === undefined ? {} : { workflowRun: input.workflowRun }),
      }).pipe(
        // A failure after the thread committed leaves its role; only a launch that never
        // created the thread loses the one stored for it.
        Effect.tapError(() =>
          roles !== undefined && !replaying
            ? Effect.gen(function* () {
                const created = yield* context.threads.getThreadShell(threadId);
                if (created === null || created.deletedAt !== null)
                  yield* roles.set(threadId, null, roleOwner);
              }).pipe(Effect.ignore({ log: true }))
            : Effect.void,
        ),
        Effect.mapError((error) => {
          if (error._tag === "AttachmentClaimError") {
            return new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.message,
            });
          }
          if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
            return new OrchestratorMcpFailure({
              code: "invalid_request",
              message: error.message,
            });
          }
          // The administrator's ceiling refuses the mode; say so rather than "unavailable".
          if (error._tag === "ThreadLaunchError" && isAboveCeilingError(error.cause)) {
            return new OrchestratorMcpFailure({
              code: "invalid_request",
              message: error.cause.message,
            });
          }
          return unavailable();
        }),
      );
      const thread = result.projection.thread;
      if (
        scope.thread === undefined &&
        scope.client !== undefined &&
        scope.client.linked !== true
      ) {
        // The thread already exists; failing here would invite a duplicate relaunch.
        yield* (yield* McpClientThreads.McpClientThreads)
          .record({
            threadId: thread.id,
            sessionId: scope.client.sessionId,
            clientLabel: scope.client.label,
          })
          .pipe(Effect.ignore({ log: true }));
      }
      const run = result.projection.runs.find((run) => run.userMessageId === messageId);
      const warning =
        project === undefined ? undefined : yield* temporaryFolderWarning(project.workspaceRoot);
      const notify = yield* ThreadNotifications.finish(
        notification,
        thread.id,
        run?.id,
        input.clientRequestId,
      );
      return {
        ...(notify === undefined ? {} : { notify }),
        threadId: thread.id,
        link: McpInvocationContext.threadLinkFor(scope, thread.id, thread.title),
        projectId: thread.projectId,
        modelSelection: thread.modelSelection,
        runId: run?.id ?? null,
        status: run?.status ?? null,
        ...(warning === undefined ? {} : { warning }),
      };
    }),
);
export class ThreadLaunchMcpService extends Context.Service<
  ThreadLaunchMcpService,
  { readonly launch: typeof launch }
>()("t3/mcp/ThreadLaunchMcpService") {}
export const layer = Layer.succeed(ThreadLaunchMcpService, { launch });
