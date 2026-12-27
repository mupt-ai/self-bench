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
# A successful app rollout may have no CLI tag yet. Check production's
# deployment history too, ignoring rejected, failed and in-progress runs.
if [[ ${1:-} == --check-deployments ]]; then
  for ((page=1; ; page++)); do
    ids=$(gh api "repos/{owner}/{repo}/deployments?environment=prod&per_page=100&page=$page" --jq '.[].id')
    [[ -n "$ids" ]] || break
    for id in $ids; do
      url=$(gh api "repos/{owner}/{repo}/deployments/$id/statuses" \
        --jq '[.[] | select(.state == "success")][0].log_url // empty')
      [[ -n "$url" ]] || continue
      [[ $url =~ /actions/runs/([0-9]+) ]] || exit 1
      deployed=$(gh api "repos/{owner}/{repo}/actions/runs/${BASH_REMATCH[1]}" --jq '.run_number')
      [[ $deployed =~ ^[0-9]+$ ]] || exit 1
      if (( deployed > GITHUB_RUN_NUMBER )); then
        echo "Production already deployed run $deployed; refusing older run $GITHUB_RUN_NUMBER." >&2
        exit 1
      fi
      break 2
    done
  done
fi
printf '%s\n' "$version"
