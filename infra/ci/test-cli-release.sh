#!/usr/bin/env bash
# Exercise publication and retries in a temporary repository without GitHub access.
set -euo pipefail
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir -p "$scratch/infra/ci" "$scratch/dist/cli"
cp infra/ci/{cli-version,publish-cli}.sh "$scratch/infra/ci/"
cd "$scratch"
git init -q
git -c user.name=test -c user.email=test@example.com commit --allow-empty -qm release
git tag cli-v0.3.19
export GITHUB_RUN_NUMBER=10 GITHUB_REF_NAME=prod-test
GITHUB_SHA=$(git rev-parse HEAD)
export GITHUB_SHA
cat > gh <<'STUB'
#!/usr/bin/env bash
set -eu
case "$1 $2" in
  'api --method')
    [[ "$*" == *"ref=refs/tags/cli-v0.4.10 -f sha=$GITHUB_SHA"* ]]
    git tag cli-v0.4.10 "$GITHUB_SHA"
    ;;
  'api --paginate')
    if [[ -e ../../draft ]]; then echo true; elif [[ -d ../../published ]]; then echo false; fi
    ;;
  'release upload')
    [[ -e ../../draft && "$6" == --clobber ]]
    cp "$4" "$5" ../../published/
    ;;
  'release edit')
    [[ "$*" == *"--draft=false --prerelease --latest=false --verify-tag"* ]]
    rm ../../draft
    ;;
  'release create')
    [[ "$3" == cli-v0.4.10 && "$4" == self-bench.js && "$5" == self-bench.js.sha256 ]]
    [[ "$*" == *"--verify-tag --prerelease --latest=false"* ]]
    mkdir ../../published
    cp "$4" "$5" ../../published/
    ;;
  'release download')
    [[ "$3" == cli-v0.4.10 && "$4" == --dir ]]
    cp ../../published/* "$5/"
    ;;
  'api repos/{owner}/{repo}/deployments?'*) printf '2\n1\n' ;;
  'api repos/{owner}/{repo}/deployments/2/statuses') echo https://github.com/test/repo/actions/runs/43/job/2 ;;
  'api repos/{owner}/{repo}/actions/jobs/2') echo "${NEWER_APPLY:-false}" ;;
  'api repos/{owner}/{repo}/actions/jobs/1') echo true ;;
  'api repos/{owner}/{repo}/actions/runs/43') echo 11 ;;
  'api repos/{owner}/{repo}/deployments/1/statuses') echo https://github.com/test/repo/actions/runs/42/job/1 ;;
  'api repos/{owner}/{repo}/actions/runs/42') echo 10 ;;
  *) exit 1 ;;
esac
STUB
chmod +x gh
export PATH="$scratch:$PATH"
(cd dist/cli && echo test > self-bench.js && shasum -a 256 self-bench.js > self-bench.js.sha256)
# A failed health check after apply blocks both retries. Rejection before apply does not.
if NEWER_APPLY=true bash infra/ci/cli-version.sh --check-deployments; then exit 1; fi
if NEWER_APPLY=true bash infra/ci/publish-cli.sh; then exit 1; fi
# A failed upload must not allow an older rollout to proceed.
if GITHUB_RUN_NUMBER=9 bash infra/ci/cli-version.sh --check-deployments; then exit 1; fi
if GITHUB_RUN_NUMBER=9 bash infra/ci/publish-cli.sh; then exit 1; fi
bash infra/ci/publish-cli.sh
if GITHUB_RUN_NUMBER=9 bash infra/ci/cli-version.sh; then exit 1; fi
if GITHUB_SHA=wrong bash infra/ci/cli-version.sh; then exit 1; fi
bash infra/ci/publish-cli.sh
touch draft
rm published/self-bench.js
bash infra/ci/publish-cli.sh
[[ ! -e draft ]]
cmp dist/cli/self-bench.js published/self-bench.js
echo changed > published/self-bench.js
if bash infra/ci/publish-cli.sh; then exit 1; fi
echo corrupt > dist/cli/self-bench.js
if bash infra/ci/publish-cli.sh; then exit 1; fi
