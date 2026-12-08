#!/usr/bin/env bash
# Upstream sync for the fork: merges the newest pingdotgg/t3code stable tag newer than the
# integration branch's upstream base (UPSTREAM_TRACK=nightly: upstream main) into the integration branch,
# checks the result, and publishes a fork preview release when everything passes. Publishing is
# deploying: the host's update guard installs the newest fork release when no threads run.
#
#   scripts/fork/upstream-sync.sh [--dry-run]
#
# Exit codes (the scheduled agent acts on them; see FORK.md):
#   0  nothing to do, or merged and released (an open sync/upstream-* PR is re-checked first)
#   3  merge conflict: an issue labelled upstream-sync (or a comment on the open sync PR)
#   4  checks, build or preflight failed: the merge is in an open PR, nothing published
#   2  environment problem (missing tool, dirty source checkout)
set -euo pipefail

FORK=${T3_FORK_REPO:-chrisohearn/t3code}
BRANCH=${T3_FORK_BRANCH:-integration/mcp-events-20261109}
UPSTREAM_URL=https://github.com/pingdotgg/t3code.git
UPSTREAM_TRACK=${UPSTREAM_TRACK:-stable}
SOURCE=${T3_FORK_SOURCE:-$HOME/.t3/sources/t3code-ownership-personal-fork-20261110}
WORKTREES=${T3_FORK_WORKTREES:-$HOME/.t3/worktrees/t3code-ownership-personal-fork-20261110}
LIVE_DB=${T3_LIVE_DB:-$HOME/.t3/userdata/statev2.sqlite}
arch=${T3_FORK_ARCH:-x64}
case "$arch" in
  x64|arm64) ;;
  *) echo "unsupported fork release architecture: $arch" >&2; exit 2 ;;
esac
export T3_FORK_ARCH="$arch"
dry_run=${1:-}

for tool in git gh docker python3 curl flock; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 2; }
done
log() { printf '[upstream-sync] %s\n' "$*" >&2; }
[[ "$UPSTREAM_TRACK" == stable || "$UPSTREAM_TRACK" == nightly ]] || { log "UPSTREAM_TRACK must be stable or nightly"; exit 2; }
cache=${XDG_CACHE_HOME:-$HOME/.cache}/t3-fork-release
mkdir -p "$cache/logs"
exec 9>"$cache/upstream-sync.lock"
flock -n 9 || { log "another sync is running"; exit 0; }

git -C "$SOURCE" remote get-url upstream >/dev/null 2>&1 ||
  git -C "$SOURCE" remote add upstream "$UPSTREAM_URL"
git -C "$SOURCE" fetch -q origin
# helper-load begin (the wrapper runs a copy of this script, so a sibling file may be missing; tested)
helper=$(dirname "${BASH_SOURCE[0]}")/upstream-stable-tag.sh
helper_tmp=""
if [[ ! -f "$helper" ]]; then
  helper=$(mktemp "$cache/upstream-stable-tag.XXXXXX.sh")
  helper_tmp=$helper
  git -C "$SOURCE" show "origin/$BRANCH:scripts/fork/upstream-stable-tag.sh" >"$helper" 2>/dev/null ||
    { log "cannot load upstream-stable-tag.sh: no sibling file and not on origin/$BRANCH"; exit 2; }
fi
source "$helper" || { log "cannot load $helper"; exit 2; }
[[ -z "$helper_tmp" ]] || rm -f "$helper_tmp"
# helper-load end
# matching-issue begin (exact title; the label also covers unrelated sync work)
find_open_conflict_issue() {
  local title=$1 issues
  issues=$(gh issue list -R "$FORK" --label upstream-sync --state open --json number,title)
  python3 -c '
import json, sys
title = sys.argv[1]
for issue in json.load(sys.stdin):
    if issue.get("title") == title:
        print(issue["number"])
        break
' "$title" <<<"$issues"
}
# matching-issue end
git -C "$SOURCE" fetch -q --no-tags upstream main
# upstream_sha is the commit the sync targets; upstream_name labels it in logs and PRs.
upstream_sha=$(git -C "$SOURCE" rev-parse upstream/main)
upstream_name="upstream main (${upstream_sha:0:10})"
release_only=0
skip_reason=""
if [[ "$UPSTREAM_TRACK" == stable ]]; then
  stable_tag=$(upstream_stable_tag)
  if [[ -z "$stable_tag" ]]; then
    upstream_sha=""
    skip_reason="there is no stable upstream tag"
  else
    git -C "$SOURCE" fetch -q --no-tags upstream "refs/tags/$stable_tag"
    upstream_sha=$(git -C "$SOURCE" rev-parse "FETCH_HEAD^{commit}")
    upstream_name="upstream $stable_tag (${upstream_sha:0:10})"
    read -r decision base <<<"$(stable_decision "$SOURCE" "origin/$BRANCH" "$upstream_sha" upstream/main)"
    [[ "$decision" == merge ]] || skip_reason="integration already contains $upstream_name"
    [[ "$decision" != wait ]] || skip_reason="waiting for a stable tag that contains ${base:0:10}"
  fi
elif git -C "$SOURCE" merge-base --is-ancestor "$upstream_sha" "origin/$BRANCH"; then
  skip_reason="integration already contains $upstream_name"
fi
if [[ -n "$skip_reason" ]]; then
  latest_tag=$(gh api "repos/$FORK/releases?per_page=100" --jq '
    .[] | select(.draft | not)
    | select(.tag_name | test("^v[0-9]+\\.[0-9]+\\.[0-9]+-preview\\.[0-9]{8}\\.[0-9]+$"))
    | . as $release
    | select(any(.assets[]; .name == "SHA256SUMS"))
    | select(any(.assets[]; .name == ("t3-" + ($release.tag_name | ltrimstr("v")) + "-linux-'"$arch"'.tar.gz")))
    | .tag_name' | sort -V | tail -1)
  if [[ -n "$latest_tag" ]]; then
    git -C "$SOURCE" fetch -q origin "refs/tags/$latest_tag:refs/tags/$latest_tag"
    if [[ "$(git -C "$SOURCE" rev-parse "$latest_tag^{tree}")" == \
          "$(git -C "$SOURCE" rev-parse "origin/$BRANCH^{tree}")" ]]; then
      log "$skip_reason; integration is published"
      exit 0
    fi
  fi
  release_only=1
  log "$skip_reason; nothing to merge, checking for an unpublished integration tree"
fi
behind=0
[[ -z "$upstream_sha" ]] || behind=$(git -C "$SOURCE" rev-list --count "origin/$BRANCH..$upstream_sha")

# An open sync PR (one a failed run opened, or an agent's conflict fix) is re-checked and, when
# it passes, merged and released. Otherwise start a new sync branch from the integration branch.
open_pr=""
# With no stable tag (upstream_sha empty) an open sync PR is still looked up, to be refused below.
if [[ "$release_only" == 0 || -z "$upstream_sha" ]]; then
  open_pr=$(gh pr list -R "$FORK" --base "$BRANCH" --state open --json number,headRefName \
    --jq '[.[] | select(.headRefName | startswith("sync/upstream-"))][0] // empty | "\(.number) \(.headRefName)"')
fi
stamp=$(date -u +%Y%m%d-%H%M)
wt="$WORKTREES/upstream-sync-$stamp"
if [[ -n "$open_pr" ]]; then
  read -r pr_number sync_branch <<<"$open_pr"
  git -C "$SOURCE" fetch -q origin "$sync_branch"
  git -C "$SOURCE" worktree add -q -B "$sync_branch" "$wt" "origin/$sync_branch"
  # open-pr-guard begin (stable mode never publishes upstream beyond the selected tag; tested)
  if [[ "$UPSTREAM_TRACK" == stable ]]; then
    pr_upstream=$(git -C "$wt" merge-base HEAD upstream/main)
    if [[ -z "$stable_tag" ]] || ! git -C "$wt" merge-base --is-ancestor "$pr_upstream" "$upstream_sha"; then
      refusal="open sync PR #$pr_number carries upstream beyond ${stable_tag:-any stable tag}; close it or rerun with UPSTREAM_TRACK=nightly"
      log "$refusal"
      [[ -n "$dry_run" ]] || gh pr comment "$pr_number" -R "$FORK" --body "$refusal" >/dev/null
      git -C "$SOURCE" worktree remove --force "$wt" 2>/dev/null || true
      exit 4
    fi
  fi
  # open-pr-guard end
  # Finish this candidate before incorporating newer upstream commits and resetting its CI.
  target_sha=$upstream_sha
  upstream_sha=$(git -C "$wt" merge-base HEAD "$target_sha")
  # The candidate may hold an older upstream commit than the newest target; name it by commit then.
  [[ "$upstream_sha" == "$target_sha" ]] || upstream_name="upstream commit (${upstream_sha:0:10})"
  behind=$(git -C "$SOURCE" rev-list --count "origin/$BRANCH..$upstream_sha")
  log "re-checking open sync PR #$pr_number ($sync_branch)"
else
  pr_number=""
  sync_branch="sync/upstream-$stamp"
  git -C "$SOURCE" worktree add -q -b "$sync_branch" "$wt" "origin/$BRANCH"
fi
cleanup() {
  # The preflight CLI is unpacked into a fresh tmp.* dir under the run's log folder (about 0.5 GiB each).
  # Remove it on every exit, including fail and dry run, so runs do not pile up extracted releases.
  if [[ -n "${tmp_cli:-}" && -d "$tmp_cli" ]]; then rm -rf -- "$tmp_cli"; fi
  [[ -n "${keep_worktree:-}" ]] || git -C "$SOURCE" worktree remove --force "$wt" 2>/dev/null || true
}
trap cleanup EXIT
cd "$wt"
logs=$(mktemp -d -p "$cache/logs" "$stamp-XXXX")
# Retention: drop run log folders older than UPSTREAM_SYNC_LOG_KEEP_DAYS (default 14). Only our own
# timestamped run folders (YYYYmmdd-HHMM-XXXX) are considered, never the current one.
log_keep_days=${UPSTREAM_SYNC_LOG_KEEP_DAYS:-14}
if [[ "$log_keep_days" =~ ^[0-9]+$ ]] && (( log_keep_days > 0 )); then
  find "$cache/logs" -mindepth 1 -maxdepth 1 -type d -regextype posix-extended \
    -regex '.*/[0-9]{8}-[0-9]{4}-[A-Za-z0-9]{4}' ! -path "$logs" -mtime +"$log_keep_days" \
    -exec rm -rf -- {} + 2>/dev/null || true
fi
if [[ "$release_only" == 1 ]]; then
  upstream_name="nothing (release-only retry)"
  log "release-only: $skip_reason; not merging upstream; logs in $logs"
else
  log "merging $upstream_name ($behind commits) on $sync_branch; logs in $logs"
fi

# Keep the PR mergeable when the integration branch moved since it was opened.
if [[ -n "$pr_number" ]] && ! git merge-base --is-ancestor "origin/$BRANCH" HEAD; then
  git merge -q --no-edit "origin/$BRANCH" >"$logs/base-merge.log" 2>&1 || {
    git merge --abort
    [[ -n "$dry_run" ]] || gh pr comment "$pr_number" -R "$FORK" \
      --body "The daily sync could not merge the latest \`$BRANCH\` into this branch (conflict). Resolve it here; nothing was released."
    exit 3
  }
fi

budget=apps/server/src/provider/agentContextBudget.json
# merge-step begin (release-only never merges upstream; tested)
if [[ "$release_only" == 1 ]]; then
  log "release-only: skipping the upstream merge"
elif git merge-base --is-ancestor "$upstream_sha" HEAD; then
  log "branch already contains $upstream_name"
elif ! git -c merge.conflictstyle=zdiff3 merge -q --no-edit \
  -m "Merge $upstream_name into $BRANCH" "$upstream_sha" >"$logs/merge.log" 2>&1; then
  # The context budget is measured output; take upstream's and re-measure below.
  if git diff --name-only --diff-filter=U | grep -qx "$budget"; then
    git checkout --theirs -- "$budget" && git add "$budget"
  fi
  conflicts=$(git diff --name-only --diff-filter=U)
  if [[ -n "$conflicts" ]]; then
    git merge --abort
    title="Upstream sync conflict: $upstream_name"
    body=$(printf 'The upstream sync could not merge `pingdotgg/t3code` %s (%s, %s commits) into `%s`.\n\nConflicting files:\n%s\n\nResolve it in a worktree from fresh `origin/%s`, following FORK.md (fork migrations stay in `ForkMigrations/`), then open a PR into `%s` from a `sync/upstream-*` branch. The next sync run checks, merges and releases it.\n' \
      "$upstream_name" "$upstream_sha" "$behind" "$BRANCH" "$(printf -- '- `%s`\n' $conflicts)" "$BRANCH" "$BRANCH")
    gh label create upstream-sync -R "$FORK" --color FBCA04 --description "Daily upstream sync" 2>/dev/null || true
    existing=$(find_open_conflict_issue "$title")
    if [[ -n "$dry_run" ]]; then
      log "dry run: would open or update an issue: $title"
    elif [[ -n "$pr_number" ]]; then
      gh pr comment "$pr_number" -R "$FORK" --body "$body" >/dev/null
      log "conflict; commented on sync PR #$pr_number"
    elif [[ -n "$existing" ]]; then
      gh issue comment "$existing" -R "$FORK" --body "$body" >/dev/null
      gh issue edit "$existing" -R "$FORK" --title "$title" >/dev/null
      log "conflict; updated issue #$existing"
    else
      gh issue create -R "$FORK" --label upstream-sync --title "$title" --body "$body"
    fi
    printf '%s\n' $conflicts >&2
    exit 3
  fi
  git commit -q --no-edit
fi
# merge-step end

fail() {
  local reason=$1
  log "FAILED: $reason"
  if [[ -n "$dry_run" ]]; then keep_worktree=1; log "dry run: worktree kept at $wt"; exit 4; fi
  git push -q -u origin "$sync_branch"
  local body
  body=$(printf 'Upstream sync: merges `pingdotgg/t3code` %s (%s, %s commits) into `%s`.\n\n**Not released: %s.**\n\nLast lines of the failing step:\n\n```\n%s\n```\n\nFix it on this branch; the next sync run re-checks, merges and releases it.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n' \
    "$upstream_name" "$upstream_sha" "$behind" "$BRANCH" "$reason" "$(tail -40 "$logs/$2" 2>/dev/null)")
  if [[ -n "$pr_number" ]]; then
    gh pr comment "$pr_number" -R "$FORK" --body "$body" >/dev/null
  else
    gh pr create -R "$FORK" --base "$BRANCH" --head "$sync_branch" \
      --title "Merge $upstream_name — needs attention" --body "$body"
  fi
  exit 4
}

# The pinned Node, as CI uses, and the pinned pnpm, installed into the cache.
source scripts/fork/node.sh
node_bin=$(fork_node_bin "$cache") || fail "could not fetch the pinned Node" merge.log
export PATH="$node_bin:$wt/node_modules/.bin:$PATH"
# Checks run beside the live service; keep them polite.
renice -n 10 $$ >/dev/null
pm=$(python3 -I -c 'import json; print(json.load(open("package.json"))["packageManager"])')
pm_prefix="$cache/${pm//@/-}"
[[ -x "$pm_prefix/bin/pnpm" ]] || npm install -g --prefix "$pm_prefix" "$pm" >"$logs/install.log" 2>&1 ||
  fail "could not install $pm" install.log
export PATH="$pm_prefix/bin:$PATH"
pnpm install --frozen-lockfile >>"$logs/install.log" 2>&1 || fail "dependency install failed" install.log

# Re-measure the agent context budget when the merge changed tool text.
if ! (cd apps/server && vp test run src/provider/AgentContextBudget.test.ts) >"$logs/budget.log" 2>&1; then
  python3 -I - "$budget" "$logs/budget.log" <<'PY'
import json, re, sys
path, log = sys.argv[1], open(sys.argv[2]).read()
measured = {k: int(v) for k, v in re.findall(r'^\+\s+"(\w+)": (\d+),?$', log, re.M)}
data = json.load(open(path))
data.update({k: v for k, v in measured.items() if k in data})
open(path, "w").write(json.dumps(data, indent=2) + "\n")
PY
  (cd apps/server && vp test run src/provider/AgentContextBudget.test.ts) >"$logs/budget.log" 2>&1 ||
    fail "agent context budget test" budget.log
  git commit -q -am "chore(server): re-measure the agent context budget after the upstream merge"
fi

# local-ci-receipt begin
local_ci_receipt_matches() {
  python3 -I - "$1" "$2" "$3" "$4" <<'PY'
import json, subprocess, sys
path, expected_tree, expected_workflow, repo = sys.argv[1:]
try:
    receipt = json.load(open(path))
    required = (
        "changes", "setup", "lint", "desktop_launch", "typecheck", "build",
        "test", "test_web", "test_server", "release_smoke", "check",
    )
    if receipt.get("verdict") != "PASS" or receipt.get("merge_clean") is not True:
        raise ValueError("receipt is not a clean PASS")
    if receipt.get("merge_tree") != expected_tree or receipt.get("workflow_blob") != expected_workflow:
        raise ValueError("tree or workflow identity differs")
    if receipt.get("worktree_removed") is not True:
        raise ValueError("receipt worktree cleanup is incomplete")
    if any((receipt.get("jobs", {}).get(job) or {}).get("status") != "PASS" for job in required):
        raise ValueError("a required workflow job is missing or not PASS")
    synthetic = receipt["local_synthetic_commit"]
    tree = subprocess.check_output(["git", "-C", repo, "rev-parse", f"{synthetic}^{{tree}}"], text=True).strip()
    if tree != expected_tree:
        raise ValueError("synthetic commit tree differs")
    for key in ("base", "head"):
        subprocess.run(["git", "-C", repo, "merge-base", "--is-ancestor", receipt[key], "HEAD"], check=True)
except (KeyError, OSError, ValueError, subprocess.CalledProcessError, json.JSONDecodeError):
    sys.exit(1)
PY
}

find_local_ci_receipt() {
  local expected_tree workflow root path digest pinned candidates
  expected_tree=$(git rev-parse 'HEAD^{tree}')
  workflow=$(git rev-parse 'HEAD:.github/workflows/ci.yml')
  root=${T3_UPSTREAM_SYNC_RECEIPT_ROOT:-$HOME/Documents/Codex}
  pinned=${T3_UPSTREAM_SYNC_CI_RECEIPT:-}
  if [[ -n "$pinned" ]]; then
    candidates=$(printf '%s\n' "$pinned")
  elif [[ -d "$root" ]]; then
    candidates=$(find "$root" -maxdepth 6 -type f -name results.json -path '*t3code-localci-*' -printf '%T@ %p\n' 2>/dev/null | sort -nr | cut -d' ' -f2-)
  else
    return 1
  fi
  while IFS= read -r path; do
    [[ -n "$path" && -f "$path" ]] || continue
    local_ci_receipt_matches "$path" "$expected_tree" "$workflow" "$(git rev-parse --show-toplevel)" || continue
    digest=$(sha256sum "$path" | cut -d' ' -f1)
    if [[ -n "${T3_UPSTREAM_SYNC_CI_RECEIPT_SHA256:-}" && "$digest" != "$T3_UPSTREAM_SYNC_CI_RECEIPT_SHA256" ]]; then
      continue
    fi
    printf '%s\t%s\n' "$path" "$digest"
    return 0
  done <<<"$candidates"
  return 1
}
# local-ci-receipt end

local_ci_receipt=""
local_ci_receipt=$(find_local_ci_receipt || true)
if [[ -n "$local_ci_receipt" ]]; then
  IFS=$'\t' read -r receipt_path receipt_sha <<<"$local_ci_receipt"
  log "reusing complete local CI receipt for exact tree $(git rev-parse --short 'HEAD^{tree}') and workflow $(git rev-parse --short HEAD:.github/workflows/ci.yml): $receipt_path (sha256 $receipt_sha); this is not hosted CI"
else
  vp fmt --check >"$logs/fmt.log" 2>&1 || fail "format check" fmt.log
  vp lint --report-unused-disable-directives >"$logs/lint.log" 2>&1 || fail "lint" lint.log
  vp run typecheck >"$logs/typecheck.log" 2>&1 || fail "typecheck" typecheck.log

  # Do not publish a failing candidate, even when the same test fails on the base.
  (cd apps/server && vp test run --maxWorkers=50% --reporter=json --outputFile="$logs/server-tests.json") \
    >"$logs/server-tests.log" 2>&1 || fail "server tests" server-tests.log
fi

day=$(date -u +%Y%m%d)
# Match upstream's nightly train: the checked-in stable package previews the next patch.
base_version=$(node scripts/resolve-nightly-release.ts --channel preview --date "$day" \
  --run-number 1 --sha "$(git rev-parse HEAD)" | sed -n 's/^base_version=//p')
[[ "$base_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "could not resolve the upstream nightly core" install.log
n=$(gh release list -R "$FORK" --limit 100 --json tagName --jq \
  "[.[] | select(.tagName | startswith(\"v$base_version-preview.$day.\"))] | length")
version="$base_version-preview.$day.$((n + 1))"
# The guard installs the newest release by `sort -V`; refuse a version that would not be newest.
latest=$(gh release list -R "$FORK" --limit 100 --json tagName,isDraft --jq '
  .[] | select(.isDraft | not) | .tagName
  | select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+(-(preview|nightly)\\.[0-9]{8}\\.[0-9]+)?$"))' |
  sed 's/^v//' | sort -V | tail -1)
[[ "$(printf '%s\n%s\n' "$latest" "$version" | sort -V | tail -1)" == "$version" ]] ||
  fail "version $version would not sort above $latest" install.log

artifacts=$(scripts/fork/build-release.sh "$version" 2>"$logs/build.log" | tail -1) ||
  fail "release build or smoke test" build.log

# The exact check the launcher runs before switching builds, read-only, on the live database.
tmp_cli=$(mktemp -d -p "$logs")
tar -xzf "$artifacts/t3-$version-linux-$arch.tar.gz" -C "$tmp_cli"
cli=$(find "$tmp_cli" -type f -name t3 -perm -u+x | head -1)
# One status from the preflight's JSON line (the log also holds stderr): `.` or `codexShadowHomes`.
preflight_status() {
  python3 -c 'import json, sys
lines = [line for line in open(sys.argv[1]) if line.startswith("{")]
try:
    result = json.loads(lines[-1])
except (IndexError, ValueError):
    sys.exit()
section = result if sys.argv[2] == "." else (result.get(sys.argv[2]) or {})
print(section.get("status", ""))' "$1" "$2"
}
for protocol in 3 4; do
  env -u CODEX_HOME -u CODEX_SQLITE_HOME "$cli" __service-preflight \
    --database-path "$LIVE_DB" --launcher-protocol "$protocol" \
    >"$logs/preflight-$protocol.json" 2>&1 || true
  [[ $(preflight_status "$logs/preflight-$protocol.json" .) == ready ]] ||
    fail "service preflight on the live database (launcher protocol $protocol)" "preflight-$protocol.json"
done
# Caller-only Codex home variables are cleared so an agent shell cannot redirect the release gate.
# `auto-settle` conflicts can be safely unlinked or moved aside by setup.
[[ $(preflight_status "$logs/preflight-4.json" codexShadowHomes) == ready ]] ||
  fail "Codex shadow home preflight (an instance's shadow conflicts with its shared home)" preflight-4.json

if [[ -n "$dry_run" ]]; then
  keep_worktree=1
  log "dry run: would prepare $sync_branch and publish $version from $artifacts (worktree kept at $wt)"
  exit 0
fi

if [[ "$release_only" == 1 ]]; then
  release_target=$(git rev-parse HEAD)
  scripts/fork/publish-release.sh "$version" "$artifacts" "$release_target" \
    "Publish the verified integration tree after an earlier publication did not finish."
  log "released previously merged integration $release_target as v$version"
  exit 0
fi

git push -q -u origin "$sync_branch"
summary=$(printf 'Upstream sync: merges `pingdotgg/t3code` %s (%s, %s commits) into `%s`.\n\nFormat, lint, typecheck, server tests, the container release build with its smoke test, and the service preflight against the live database passed. Prepared release candidate `v%s`; publication follows a successful merge.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n' \
  "$upstream_name" "$upstream_sha" "$behind" "$BRANCH" "$version")
if [[ -n "$pr_number" ]]; then
  pr_url=$(gh pr view "$pr_number" -R "$FORK" --json url --jq .url)
  gh pr comment "$pr_number" -R "$FORK" --body "$summary" >/dev/null
else
  pr_url=$(gh pr create -R "$FORK" --base "$BRANCH" --head "$sync_branch" \
    --title "Merge $upstream_name" --body "$summary")
fi
# Observe once, then let the next scheduled run resume this PR; never merge while CI is pending.
checks=$(gh pr checks "$pr_url" -R "$FORK" --json name,bucket) || {
  log "hosted checks are pending or failing for $pr_url; nothing released"
  exit 4
}
python3 -I -c 'import json,sys; c=json.load(sys.stdin); sys.exit(0 if c and all(x["bucket"] in ("pass", "skipping") for x in c) else 1)' \
  <<<"$checks" || { log "hosted checks have not all passed for $pr_url; nothing released"; exit 4; }
# The synchronous API refuses pending checks instead of silently enabling auto-merge.
merge_commit=$(gh api --method PUT "repos/$FORK/pulls/${pr_url##*/}/merge" \
  -f merge_method=merge -f sha="$(git rev-parse HEAD)" \
  --jq 'if .merged then .sha else error(.message) end') || {
  log "merge has not completed for $pr_url; nothing released"
  exit 4
}
git -C "$SOURCE" fetch -q origin
scripts/fork/publish-release.sh "$version" "$artifacts" "$merge_commit" \
  "Upstream sync: pingdotgg/t3code $upstream_name merged into $BRANCH ($pr_url)."
log "released v$version from $merge_commit"
