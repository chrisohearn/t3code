#!/usr/bin/env bash
# Publishes a fork release from build-release.sh output. The target commit must have the tree the
# archive was built from (for a PR build, its merge commit on the integration branch).
#
#   scripts/fork/publish-release.sh <version> <artifacts-dir> <target-commit> <notes>
#
# Publishing is deploying: the host's update guard installs the newest fork release when idle.
set -euo pipefail

version=${1:?version}; artifacts=${2:?artifacts dir}; target=${3:?target commit}; notes=${4:?notes}
repo_slug=${T3_FORK_REPO:-chrisohearn/t3code}
log() { printf '[publish-release] %s\n' "$*" >&2; }
arch=${T3_FORK_ARCH:-x64}
case "$arch" in
  x64|arm64) ;;
  *) echo "unsupported fork release architecture: $arch" >&2; exit 2 ;;
esac
archive="t3-$version-linux-$arch.tar.gz"
compatibility_note_marker=CODEX_SHADOW_COMPATIBILITY_RELEASE_NOTE_V1
# Upstream preview tags share the fork's naming; only fork releases carry this publisher.
previous_preview=
for tag in $(git tag --list 'v*-preview.*' --merged "$target" --sort=-v:refname); do
  if git cat-file -e "$tag:scripts/fork/publish-release.sh" 2>/dev/null; then
    previous_preview=$tag
    break
  fi
done
include_compatibility_note=1
if [[ -n "$previous_preview" ]] &&
  git grep -Fq "$compatibility_note_marker" "$previous_preview" -- scripts/fork/publish-release.sh; then
  include_compatibility_note=0
fi
if (( include_compatibility_note )) && [[ "$notes" != *"Codex shadow compatibility:"* ]]; then
  notes+=$'\n\nCodex shadow compatibility: older fork releases may refuse to start a Codex instance after it creates local memories_v2 data. This release preserves that local data and removes only legacy links to the shared directory.'
fi
built=$(cut -d' ' -f2 "$artifacts/../build.txt")
[[ "$(git rev-parse "$built^{tree}")" == "$(git rev-parse "$target^{tree}")" ]] ||
  { echo "target $target does not have the tree that was built ($built)" >&2; exit 1; }
git merge-base --is-ancestor "$target" "origin/${T3_FORK_BRANCH:-integration/mcp-events-20261109}" ||
  { echo "target $target is not on the pushed integration branch" >&2; exit 1; }
(cd "$artifacts" && [[ "$(cat SHA256SUMS)" == *"  $archive" ]] && sha256sum -c SHA256SUMS)

tag="v$version"
tag_ref="refs/tags/$tag"
target_commit=$(git rev-parse "$target^{commit}")
normalize_github_repo_url() {
  local url=$1 path
  case "$url" in
    https://github.com/*) path=${url#https://github.com/} ;;
    http://github.com/*) path=${url#http://github.com/} ;;
    ssh://git@github.com/*) path=${url#ssh://git@github.com/} ;;
    git@github.com:*) path=${url#git@github.com:} ;;
    *) return 1 ;;
  esac
  path=${path%.git}
  [[ "$path" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 1
  printf '%s\n' "${path,,}"
}
[[ "$repo_slug" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || {
  echo "invalid release repository slug" >&2
  exit 2
}
expected_repo=${repo_slug,,}
mapfile -t push_urls < <(git remote get-url --push --all origin)
((${#push_urls[@]} == 1)) || {
  echo "refusing publication: origin must have exactly one push destination for $repo_slug" >&2
  exit 1
}
push_url=${push_urls[0]}
push_repo=$(normalize_github_repo_url "$push_url") || {
  echo "refusing publication: origin push destination is not a recognized GitHub repository URL" >&2
  exit 1
}
[[ "$push_repo" == "$expected_repo" ]] || {
  echo "refusing publication: origin push destination does not match release repository $repo_slug" >&2
  exit 1
}
remote_tag_commit() {
  local refs peeled direct
  refs=$(git ls-remote "$push_url" "$tag_ref" "${tag_ref}^{}")
  peeled=$(awk -v ref="${tag_ref}^{}" '$2 == ref { print $1 }' <<<"$refs")
  if [[ -n "$peeled" ]]; then
    printf '%s\n' "$peeled"
    return
  fi
  direct=$(awk -v ref="$tag_ref" '$2 == ref { print $1 }' <<<"$refs")
  if [[ -n "$direct" ]]; then
    printf '%s\n' "$direct"
  fi
}

published_tag_commit=$(remote_tag_commit)
if [[ -n "$published_tag_commit" ]]; then
  [[ "$published_tag_commit" == "$target_commit" ]] || {
    echo "refusing to publish $tag: remote tag points to $published_tag_commit, expected $target_commit" >&2
    exit 1
  }
  log "verified existing $tag at $target_commit"
else
  if ! git push "$push_url" "$target_commit:$tag_ref"; then
    published_tag_commit=$(remote_tag_commit)
    [[ "$published_tag_commit" == "$target_commit" ]] || {
      echo "could not create $tag at $target_commit; remote tag is ${published_tag_commit:-absent}" >&2
      exit 1
    }
    log "verified concurrent creation of $tag at $target_commit"
  else
    log "pushed $tag at $target_commit"
  fi
fi
published_tag_commit=$(remote_tag_commit)
[[ "$published_tag_commit" == "$target_commit" ]] || {
  echo "remote tag $tag changed during publication: ${published_tag_commit:-absent}, expected $target_commit" >&2
  exit 1
}
gh release create "$tag" -R "$repo_slug" --verify-tag --prerelease \
  --title "$tag" --notes "$notes" "$artifacts/$archive" "$artifacts/SHA256SUMS"
gh release view "v$version" -R "$repo_slug" --json assets,isPrerelease --jq '{isPrerelease, assets: [.assets[].name]}'
