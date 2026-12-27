#!/usr/bin/env bash
# A production workflow run keeps its number across retries. All callers
# check out all tags so an older retry can't roll back just one component.
set -euo pipefail
version="0.4.${GITHUB_RUN_NUMBER:?}"
tag="cli-v$version"
latest=$(git tag --list 'cli-v[0-9]*' --sort=-version:refname | sed -n '1p')
if [[ -n "$latest" ]] && ! printf '%s\n' "$latest" "$tag" | sort -V -C; then
  echo "Refusing to release $tag after $latest. Publish a new production release instead." >&2
  exit 1
fi
if [[ "$latest" == "$tag" && $(git rev-parse "$tag^{commit}") != "${GITHUB_SHA:?}" ]]; then
  echo "$tag already points to another commit" >&2
  exit 1
fi
if [[ ${1:-} == --reserve && "$latest" != "$tag" ]]; then
  gh api --method POST "repos/{owner}/{repo}/git/refs" \
    -f ref="refs/tags/$tag" -f sha="${GITHUB_SHA:?}" --silent
fi
printf '%s\n' "$version"
