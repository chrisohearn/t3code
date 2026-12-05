#!/usr/bin/env bash
# Tests publish-release.sh's previous-release selection against throwaway local repositories;
# no network, gh is stubbed and records the release notes instead of publishing.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'if [[ -d "$tmp" ]]; then rm -r -- "$tmp" </dev/null; fi' EXIT
mkdir "$tmp/bin"
cat >"$tmp/bin/gh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[[ "$1 $2" == "release create" ]] && { while [[ "$1" != --notes ]]; do shift; done; printf '%s' "$2" >"$GH_NOTES"; exit 0; }
[[ "$1 $2" == "release view" ]] && { echo '{}'; exit 0; }
exit 1
SH
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t

fail=0
check() { [[ "$2" == "$3" ]] && echo "ok   $1" || { echo "FAIL $1: got '$2', want '$3'"; fail=1; }; }

# Upstream preview tags share the fork's name shape but never carry scripts/fork.
upstream_tag=v0.1.14-preview.20261203.5000
fork_tag=v0.1.13-preview.20261127.2
version=0.1.14-preview.20261205.1

# <dir> <fork publisher content or empty for no fork release>; upstream's tagged commit is merged in.
make_repo() {
  local r=$1
  git init -q -b integration "$r"
  git -C "$r" commit -q --allow-empty -m base
  git -C "$r" branch upstream
  if [[ -n "$2" ]]; then
    mkdir -p "$r/scripts/fork"
    printf '%s\n' "$2" >"$r/scripts/fork/publish-release.sh"
    git -C "$r" add scripts
    git -C "$r" commit -q -m fork-release
    git -C "$r" tag "$fork_tag"
  fi
  git -C "$r" checkout -q upstream
  printf 'upstream\n' >"$r/upstream.txt"
  git -C "$r" add upstream.txt
  git -C "$r" commit -q -m upstream-preview
  git -C "$r" tag "$upstream_tag"
  git -C "$r" checkout -q integration
  git -C "$r" merge -q --no-edit upstream
  git -C "$r" update-ref refs/remotes/origin/integration HEAD
}

# <dir>; prints "rc=N notes=<count of compatibility paragraphs>"
publish() {
  local r=$1 target artifacts rc
  target=$(git -C "$r" rev-parse HEAD)
  artifacts=$r.out/artifacts
  mkdir -p "$artifacts"
  printf 'build %s\n' "$target" >"$r.out/build.txt"
  printf 'archive\n' >"$artifacts/t3-$version-linux-x64.tar.gz"
  (cd "$artifacts" && sha256sum "t3-$version-linux-x64.tar.gz" >SHA256SUMS)
  : >"$r.out/notes"
  set +e
  (cd "$r" && GH_NOTES=$r.out/notes T3_FORK_REPO=test/fork T3_FORK_BRANCH=integration \
    bash "$here/publish-release.sh" "$version" "$artifacts" "$target" 'Sync note.') >/dev/null 2>&1
  rc=$?
  set -e
  echo "rc=$rc notes=$(grep -c 'Codex shadow compatibility:' "$r.out/notes")"
}

make_repo "$tmp/marked" CODEX_SHADOW_COMPATIBILITY_RELEASE_NOTE_V1
check "newer upstream tag: fork publisher with the marker retires the note" "$(publish "$tmp/marked")" "rc=0 notes=0"
make_repo "$tmp/unmarked" 'older publisher'
check "newer upstream tag: fork publisher without the marker adds the note once" "$(publish "$tmp/unmarked")" "rc=0 notes=1"
make_repo "$tmp/upstream-only" ""
check "only an upstream tag: the note is added once" "$(publish "$tmp/upstream-only")" "rc=0 notes=1"
exit $fail
