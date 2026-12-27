#!/usr/bin/env bash
set -euo pipefail

CLI_VERSION=$(bash infra/ci/cli-version.sh)
cd dist/cli
sha256sum -c self-bench.js.sha256
tag="cli-v${CLI_VERSION:?}"
# A failed publish can be retried without rebuilding or redeploying. Never
# overwrite a previous release or make an old retry the installer's default.
if git show-ref --verify --quiet "refs/tags/$tag"; then
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  gh release download "$tag" --dir "$tmp" --pattern 'self-bench.js*'
  cmp self-bench.js "$tmp/self-bench.js"
  cmp self-bench.js.sha256 "$tmp/self-bench.js.sha256"
  echo "$tag already published"
  exit 0
fi
# Older installations look for cli-v* prereleases. Keep that download path
# without requiring a second release action or changing GitHub's Latest badge.
gh release create "$tag" self-bench.js self-bench.js.sha256 \
  --target "${GITHUB_SHA:?}" --prerelease --latest=false \
  --title "SelfBench CLI $CLI_VERSION" \
  --notes "Built with ${GITHUB_REF_NAME:?} ($GITHUB_SHA). Upgrade with sbench update."
