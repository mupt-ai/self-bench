#!/usr/bin/env bash
set -euo pipefail

CLI_VERSION=$(bash infra/ci/cli-version.sh --check-deployments)
cd dist/cli
sha256sum -c self-bench.js.sha256
tag="cli-v${CLI_VERSION:?}"
if ! git show-ref --verify --quiet "refs/tags/$tag"; then
  gh api --method POST "repos/{owner}/{repo}/git/refs" \
    -f ref="refs/tags/$tag" -f sha="${GITHUB_SHA:?}" --silent
fi
# Look up drafts explicitly: an interrupted upload can leave a release with
# only some assets. Only replace assets while it is still our unpublished draft.
state=$(gh api --paginate 'repos/{owner}/{repo}/releases?per_page=100' \
  --jq ".[] | select(.tag_name == \"$tag\") | .draft")
case "$state" in
  '')
    gh release create "$tag" self-bench.js self-bench.js.sha256 \
      --verify-tag --prerelease --latest=false \
      --title "SelfBench CLI $CLI_VERSION" \
      --notes "Built with ${GITHUB_REF_NAME:?} ($GITHUB_SHA). Upgrade with sbench update."
    ;;
  true)
    gh release upload "$tag" self-bench.js self-bench.js.sha256 --clobber
    gh release edit "$tag" --draft=false --prerelease --latest=false --verify-tag
    ;;
  false)
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    gh release download "$tag" --dir "$tmp" --pattern 'self-bench.js*'
    cmp self-bench.js "$tmp/self-bench.js"
    cmp self-bench.js.sha256 "$tmp/self-bench.js.sha256"
    echo "$tag already published"
    ;;
  *) echo "Ambiguous release for $tag" >&2; exit 1 ;;
esac
