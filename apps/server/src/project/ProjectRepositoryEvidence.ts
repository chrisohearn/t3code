import { type GitCommandError, type ProjectId } from "@t3tools/contracts";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import * as Project from "./ProjectService.ts";

class InvalidProjectRepository extends Schema.TaggedError<InvalidProjectRepository>()(
  "InvalidProjectRepository",
  { detail: Schema.String },
) {}

interface RepositoryEvidence {
  readonly projectId: ProjectId;
  readonly repository: { readonly host: string; readonly owner: string; readonly name: string };
  readonly baseRef: string;
  readonly commitSha: string | null;
}

export class ProjectRepositoryEvidence extends Context.Service<
  ProjectRepositoryEvidence,
  {
    readonly read: (input: {
      readonly projectId: ProjectId;
      readonly baseRef?: string | undefined;
      readonly fetch: boolean;
    }) => Effect.Effect<
      RepositoryEvidence,
      InvalidProjectRepository | GitCommandError | Project.ProjectServiceError
    >;
  }
>()("t3/project/ProjectRepositoryEvidence") {}

export const layer = Layer.effect(
  ProjectRepositoryEvidence,
  Effect.gen(function* () {
    const projects = yield* Project.ProjectService;
    const git = yield* Git.GitVcsDriver;
    const workflow = yield* GitWorkflow.GitWorkflowService;

    return ProjectRepositoryEvidence.of({
      read: Effect.fn("ProjectRepositoryEvidence.read")(function* (input) {
        const project = yield* projects.getById(input.projectId);
        if (Option.isNone(project))
          return yield* new InvalidProjectRepository({ detail: "The project was not found." });
        const cwd = project.value.workspaceRoot;
        const baseRef = input.baseRef ?? "HEAD";
        const isCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseRef);
        const branchRef = baseRef.replace(/^refs\/heads\//, "");
        const isBranch = !isCommit && baseRef !== "HEAD";
        if (isBranch) {
          const validation = yield* git.execute({
            operation: "ProjectRepositoryEvidence.validateBranch",
            cwd,
            args: ["check-ref-format", `refs/heads/${branchRef}`],
            allowNonZeroExit: true,
          });
          if (validation.exitCode !== 0 || branchRef.startsWith("-") || branchRef === "HEAD")
            return yield* new InvalidProjectRepository({
              detail: "Expected a Git branch or full commit ID.",
            });
        }

        const tracking = isBranch
          ? yield* workflow.resolveWorktreeBaseRemote({ cwd, refName: branchRef })
          : null;
        const remoteName = tracking?.remoteName ?? (yield* git.resolvePrimaryRemoteName(cwd));
        const { stdout } = yield* git.execute({
          operation: "ProjectRepositoryEvidence.remote",
          cwd,
          args: ["remote", "get-url", "--", remoteName],
        });
        const parsed = parseGitRemoteRepository(stdout.trim());
        if (parsed === null)
          return yield* new InvalidProjectRepository({
            detail: "The selected remote has no canonical repository.",
          });
        const segments = parsed.path.split("/");
        const name = segments.pop()!;
        const repository = { host: parsed.host, owner: segments.join("/"), name };

        let commitSha: string | null;
        if (input.fetch) {
          const resolved = isCommit
            ? yield* git.fetchRefCommit({ cwd, ref: baseRef.toLowerCase() })
            : isBranch
              ? yield* workflow.fetchWorktreeBaseCommit({
                  cwd,
                  refName: branchRef,
                  remote: tracking ?? { remoteName, branchName: branchRef },
                })
              : null;
          if (resolved === null || (isCommit && resolved.commitSha !== baseRef.toLowerCase()))
            return yield* new InvalidProjectRepository({
              detail: "The selected remote did not provide the requested base.",
            });
          commitSha = resolved.commitSha;
        } else {
          commitSha = yield* git.resolveCommit({ cwd, revision: baseRef }).pipe(
            Effect.map((result) => result.commitSha),
            Effect.orElseSucceed(() => null),
          );
        }
        return { projectId: input.projectId, repository, baseRef, commitSha };
      }),
    });
  }),
);
