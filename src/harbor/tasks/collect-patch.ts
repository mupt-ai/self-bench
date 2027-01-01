// The agent runs as root, so it can reach base.git. The hook records the baseline's history as
// tree ids (post-setup, then snapshot); the verifier checks it against its own untouched HEAD.
const BASE_GIT = "git --git-dir=/opt/selfbench/base.git --work-tree=/app";
const legacyCollect = [
  `${BASE_GIT} log --format=%T HEAD > /opt/selfbench/agent-base`,
  `${BASE_GIT} add -A`,
  `${BASE_GIT} diff --cached --binary HEAD > /opt/selfbench/agent.patch`,
].join(" && ");

// Setup can commit compiled outputs, so .gitignore alone won't keep rebuilds out of
// binary patches. Exclude only object and library paths in the two output trees.
const exclusions = ["build", "install"].flatMap((dir) =>
  ["o", "so", "so.[0-9]*", "a"].map((ext) => `':(top,exclude,glob)${dir}/**/*.${ext}'`),
);
export const COLLECT_AGENT_PATCH = legacyCollect.replace(
  "add -A",
  `add -A -- ${exclusions.join(" ")}`,
);

// Existing bundles carry the original hook in task.toml. Leave custom hooks alone.
export function resolveCollectCommand(command: string): string {
  return command === legacyCollect ? COLLECT_AGENT_PATCH : command;
}
