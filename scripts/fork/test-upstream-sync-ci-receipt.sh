#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
tmp=$(mktemp -d)
trap 'rm -r -- "$tmp" </dev/null' EXIT
repo="$tmp/repo"
mkdir -p "$repo/.github/workflows"
git init -q -b main "$repo"
git -C "$repo" config user.name test
git -C "$repo" config user.email test@example.invalid
printf 'name: test\n' >"$repo/.github/workflows/ci.yml"
git -C "$repo" add .
git -C "$repo" commit -qm fixture
base=$(git -C "$repo" rev-parse HEAD)
tree=$(git -C "$repo" rev-parse 'HEAD^{tree}')
workflow=$(git -C "$repo" rev-parse HEAD:.github/workflows/ci.yml)
synthetic=$(git -C "$repo" commit-tree "$tree" -p "$base" -m synthetic)

block=$(sed -n '/^local_ci_receipt_matches() {/,/^}/p' "$here/upstream-sync.sh")
[[ -n "$block" ]] || { echo "FAIL: receipt validator not found" >&2; exit 1; }
eval "$block"

python3 - "$tmp/pass.json" "$tree" "$workflow" "$base" "$synthetic" <<'PY'
import json, sys
path, tree, workflow, base, synthetic = sys.argv[1:]
jobs = {name: {"status": "PASS"} for name in (
    "changes", "setup", "lint", "desktop_launch", "typecheck", "build",
    "test", "test_web", "test_server", "release_smoke", "check",
)}
json.dump({"verdict":"PASS", "merge_clean":True, "merge_tree":tree,
           "workflow_blob":workflow, "worktree_removed":True,
           "base":base, "head":base, "local_synthetic_commit":synthetic,
           "jobs":jobs}, open(path,"w"))
PY

# The current shell's cwd must not affect validation; pass the fixture's own repository explicitly.
if git -C "$repo" rev-parse --show-toplevel >/dev/null && local_ci_receipt_matches "$tmp/pass.json" "$tree" "$workflow" "$repo"; then
  echo "PASS: exact tree, workflow, required jobs and synthetic merge receipt accepted"
else
  echo "FAIL: complete receipt was rejected" >&2
  exit 1
fi

python3 - "$tmp/pass.json" "$tmp" <<'PY'
import json, sys
d=json.load(open(sys.argv[1]))
for name, mutate in (
    ("tree", lambda x: x.update(merge_tree="0"*40)),
    ("workflow", lambda x: x.update(workflow_blob="0"*40)),
    ("job", lambda x: x["jobs"].update(test_server={"status":"FAIL"})),
    ("cleanup", lambda x: x.update(worktree_removed=False)),
):
    c=json.loads(json.dumps(d)); mutate(c)
    json.dump(c, open(f"{sys.argv[2]}/{name}.json","w"))
PY

for name in tree workflow job cleanup; do
  if local_ci_receipt_matches "$tmp/$name.json" "$tree" "$workflow" "$repo"; then
    echo "FAIL: accepted receipt with wrong $name" >&2
    exit 1
  fi
done
echo "PASS: tree, workflow, failing job, and incomplete cleanup mismatches rejected"
