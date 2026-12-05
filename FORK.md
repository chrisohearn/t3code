# Fork notes (chrisohearn/t3code)

This fork follows `pingdotgg/t3code` stable release tags (see Upstream sync and releases). Its integration branch is `integration/mcp-events-20261109`, and the live server on Chris's machine runs its fork preview releases. Keep fork changes small and in fork-only files where possible, so upstream merges stay cheap.

For CEW follow-up drain work in this fork, read the [source-only factory grant](docs/factory-grant.md) from the authenticated `integration/mcp-events-20261109` branch before issue selection or source work.

## Database migrations

Upstream owns every id in `effect_sql_migrations`. Effect's migrator skips every id up to the highest recorded one, so a fork migration that takes an upstream id silently blocks upstream's migration with that id, and upstream builds then refuse to start on the database.

- Put fork migrations in `apps/server/src/persistence/ForkMigrations/NNN_Name.ts` and register them in `ForkMigrations.ts`. They are recorded in `t3_fork_migrations`, with ids local to that table, and run after all upstream migrations.
- Never add a file to `apps/server/src/persistence/Migrations/` or an entry to `Migrations.ts` in the fork. Those come only from upstream merges.
- Never rename a fork migration. Startup (`repairForkMigrationHistory`) finds fork migrations that older fork builds recorded in `effect_sql_migrations` by name, moves them to `t3_fork_migrations` with their original `created_at`, and so lets upstream's migrations at those ids run. It runs in one transaction and does nothing once nothing is left to move.
- A fork migration name must never equal an upstream migration name; a test enforces it.

### Assigning fork migration ids

Effect applies only migration ids above the highest applied id. Landing a higher
id first can therefore prevent a lower migration from ever running.

Assign the final id at merge time: fetch `origin/integration/mcp-events-20261109`,
inspect its `ForkMigrations.ts`, and use the highest id on that tip plus one.
Re-check the tip immediately before merging. A PR containing a migration merges
only when every lower id is already on the tip; never merge it while a lower-id
migration PR is unmerged. Earlier allocations are provisional. When the final id
changes, update the unmerged candidate and repeat its migration checks and hosted
gates. Never renumber a merged migration.

Keep the existing registry test in
[`ForkMigrations.test.ts`](apps/server/src/persistence/ForkMigrations.test.ts): it
checks registration against migration files and requires unique, strictly
increasing ids. It cannot enforce the order in which separate PRs merge; the tip
check remains required.

## Post-merge CI

Upstream's `ci.yml` runs on pull requests and on pushes to `main`, and this fork never pushes to `main`, so a merge into the integration branch was never re-verified. `.github/workflows/fork-post-merge-ci.yml` runs every `ci.yml` job on each push to `integration/mcp-events-20261109`. It is generated: `scripts/fork/sync-integration-ci.sh` copies `ci.yml`'s jobs under a new trigger, which keeps `ci.yml` untouched. After an upstream merge that changes `ci.yml`, run the script and commit the result. The workflow's first job warns when the copy is stale.

## Evals

[evals/README.md](evals/README.md) asks for paid model runs when a change touches agent instructions, MCP tool descriptions or schemas. On this fork those runs are not part of the gate (the owner's decision, 2026-11-14). For such a change, the gate is:

- hosted CI, including the eval package's typecheck and grader tests;
- the `Agent context budget` check, which fails when the measured agent context grows;
- the review of record on the PR.

Run paid evals only with the owner's fresh go-ahead for that run. No eval model provider is set up on the fork's host, so the proxy-backed evals stop at startup with a message saying so.

## Upstream sync and releases

Stable-tag tracking (Chris's decision, 2026-11-13): `UPSTREAM_TRACK` selects the upstream target. The default, `stable`, targets the newest upstream release that is neither a prerelease nor a draft and is named `vX.Y.Z` (`scripts/fork/upstream-stable-tag.sh` prints it, sorted by version). `UPSTREAM_TRACK=nightly` targets upstream `main`, for an explicit manual run only. The sync never merges upstream `main` otherwise. In stable mode the script fetches the tag and uses its commit wherever `main` was used, and PR titles, bodies and logs name the tag:

- The integration branch already contains the tag: nothing to merge. It publishes an unpublished integration tree, otherwise exits 0.
- The tag is newer and contains the branch's current upstream merge-base: it merges the tag.
- The tag does not contain that base (the fork is ahead of stable): it logs `waiting for a stable tag that contains <base>` and takes the same release-only path as the first case.

Releases keep the `<upstream core>-preview.<UTC date>.<n>` naming, whatever the track. `scripts/fork/test-upstream-stable-tag.sh` tests the tag selection and these decisions against throwaway repositories and runs in `fork-host-guard.yml`.

`scripts/fork/upstream-sync.sh` runs hourly from a T3 scheduled task on Chris's machine (it needs Chris's `gh` login, Docker, and read access to the live database for the preflight). It:

1. Fetches the target (the newest stable tag; see above). If the integration branch already contains it, or is ahead of every stable tag, it verifies that the integration tree is published and retries an unfinished publication.
2. Merges a newer tag on a `sync/upstream-<UTC stamp>` branch, or re-checks an open `sync/upstream-*` PR (one a failed run opened, or an agent's conflict fix). `agentContextBudget.json` conflicts are taken from upstream and re-measured.
3. Runs format, lint, typecheck and the server tests. Every test must pass; pre-existing failures still block publication. It may reuse a retained local CI receipt only when the receipt is a complete PASS for the exact candidate merge tree and `.github/workflows/ci.yml` blob, its synthetic merge tree matches, every required job passed, and the recorded base/head are ancestors of the candidate. The log records the receipt path and SHA-256 and identifies it as local evidence, not hosted CI. Set `T3_UPSTREAM_SYNC_CI_RECEIPT` to pin a receipt, optionally with `T3_UPSTREAM_SYNC_CI_RECEIPT_SHA256`; otherwise the script searches `T3_UPSTREAM_SYNC_RECEIPT_ROOT` (default `~/Documents/Codex`) for `t3code-localci-*` results. Missing, incomplete, failed, or mismatched receipts fall back to the normal checks.
4. Builds the release in a container (`scripts/fork/build-release.sh`, the recipe every `v0.1.9-preview.*` release used) and smoke-tests it, then runs the built CLI's `__service-preflight` read-only against the live database for launcher protocols 3 and 4. The release gate clears caller-provided `CODEX_HOME` and `CODEX_SQLITE_HOME` so an agent shell cannot redirect the check; per-instance environment from T3 settings still applies. The same output reports each configured Codex instance's shadow home; an instance whose shadow the new build would refuse to set up (`not-ready`) or could not inspect (`unknown`) stops the release. `auto-settle` conflicts are safe for setup: a legacy `memories_v2` link is removed without changing its shared target, while the shadow's own SQLite databases are moved to a dated backup beside the shadow.
5. When all of that and the hosted checks pass, it merges the PR and publishes `v<upstream nightly core>-preview.<UTC date>.<n>` with the tarball and `SHA256SUMS` (`scripts/fork/publish-release.sh`). The host's update guard then installs it when no threads are running.

A conflict opens (or updates) an issue labelled `upstream-sync`, or comments on the open sync PR. A failed check opens a PR that says what failed. Neither publishes anything. The scheduled agent watches a pending PR and resumes on CI/review completion, so publication need not wait until the next hourly check. An existing candidate is completed before newer upstream changes are added, preventing repeated CI resets. Exit codes: 0 done or nothing to do, 3 conflict, 4 failed check, 2 environment problem.

To release by hand from a clean, merged integration commit: `scripts/fork/build-release.sh <version>`, then `scripts/fork/publish-release.sh <version> <artifacts-dir> <merge-commit> "<notes>"`. Versions must sort above every earlier fork release under `sort -V`, because the guard installs the newest one. The default build is Linux x64; `T3_FORK_ARCH=arm64` requires a native Linux ARM64 host and builds the SEA without a cross-target flag so Node applies its ARM64 page-size workaround. Each published preview tag also starts `fork-artifact-qualification.yml` on native Linux ARM64 and the existing desktop release builders. It uploads a Linux ARM64 CLI archive with `SHA256SUMS` and source provenance, plus a Windows x64 Beta installer with its checksum, Authenticode status, product identity and source commit. These are Actions qualification artifacts; they are not attached to the release or installed automatically.

The host update guard that installs these releases lives in `scripts/fork/host/t3-update-guard/` (see its README). It waits up to 30 min for an idle server, then forces the update after a bounded wait for pending approvals and in-flight tool calls. It never stops the service while the kernel shows the exit hang, and it reports which interrupted threads continued. It prefers builds with a positive Codex shadow preflight, but keeps a database-compatible build running if no safer fallback is known; a shadow conflict disables only that Codex instance. Change it here, run `test-guard.sh`, then install it.

### Codex shadow compatibility

New releases no longer link the shared `memories_v2` directory into Codex shadow homes. If a prior release has already created that link, the new release removes the link and keeps the shared contents; any real, instance-local `memories_v2` directory is left in place. After Codex creates local memories, an older release may treat that directory as an unsupported shadow conflict and refuse to start that Codex instance. The server can still serve other work, and the update guard keeps a database-compatible build running. Upgrade to a release that recognizes local `memories_v2` before expecting that provider instance to start; do not remove its local memories to make an older build run.

The service's `T3CODE_RELEASE_BASE_URL` selects the fork feed for both metadata and
self-update targets. An upstream desktop's exact nightly target resolves to the
newest published fork archive for the host platform; exact fork versions remain
exact. Feed failures never fall back to npm or upstream archives. The service
launcher and runtime must be upgraded together through `t3-service-update`, which
waits for idle and snapshots the stopped database before changing it.

Fork release cores use upstream's `scripts/resolve-nightly-release.ts`, which
previews the next patch after the checked-in desktop version. Using the stable
package core directly leaves nightly clients reporting version skew even after
an upstream sync.
