# Engineering factory source-only grant

This grant covers source delivery in this fork under its existing repository and owner rules. The authorized actor is the **CEW follow-up drain** and the issue lanes it starts. Read this file from the authenticated `integration/mcp-events-20261109` branch, the fork's working branch, before selection or source work. `main` mirrors upstream and carries no grant. If this file is absent from the integration branch, cannot be read, or the drain's governing contract excludes this repository, stop. Removing this file from the integration branch revokes this repository grant.

## Allowed actions

- Select open, unparked issues within approved scope. Record missing binary acceptance criteria and retire issues only with evidence of their disposition.
- Prepare source, tests and documentation from the fresh integration branch and deliver them through a PR to that branch under the [fork guide](../FORK.md) and the [repository guidance](../AGENTS.md). Follow the repository's ownership, admission and stop conditions.
- Require a completed hosted Codex review or the eligible fallback below. Require the CI required for the candidate on the exact PR head. Hold for missing or failed required evidence or open blocking findings, including where GitHub provides no branch protection. When repository policy and the drain contract permit agent merge, use the repository's required merge with an exact-head match.
- When provider evidence shows that hosted Codex review could not complete because of quota or a service failure, use the [independent source-review fallback](https://github.com/Revotech-Networks/codex-engineering-workflows/blob/main/skills/revotech-engineering/references/judgment-contract.md#hosted-review-is-the-source-review) on the exact PR head. Record the provider failure and retain the fresh independent review on the PR as the review of record. Resolve blocking findings from any completed review. All required security review, CI, local proof, merge authority and live approval conditions still apply.

## Live work and stop conditions

- Stop for anything outside approved source scope or requiring a protected authority decision, including new dependencies, credentials, providers, destinations, privileges, spend, production data changes or an Assured implementation.
- Never write to `main`. Upstream merges belong to the hourly upstream sync, which takes upstream stable release tags only; stop for any upstream merge, `sync/upstream-*` branch or PR, or change to the sync procedure in the [fork guide](../FORK.md#upstream-sync-and-releases).
- Follow the fork's [database migration rules](../FORK.md#database-migrations). Stop for a release, publication, deployment or change to the live T3 service; those stay in their existing flow.
- This fork is public. Keep private details out of its issues, PRs, commits and files.
- When a done-check needs live evidence, leave the issue open, name the live owner on it and omit PR closing keywords. Close only after that owner confirms the result.

## Owner decisions

On 2026-12-01 Chris chose **“Include them fully”**, approving this repository for the source-only grant. Verdict `4e7e037e-0428-4c51-8e8d-02cf8e632013`. A fresh Oracle then placed the grant on the integration branch rather than `main`, inside that approval.

On 2026-12-07 Chris removed the factory's process guardrails in his own T3 app: passing CI plus one review, the hosted review or the fallback-ladder review when the hosted one is limited, is enough to merge. This adds the fallback above to this grant.
