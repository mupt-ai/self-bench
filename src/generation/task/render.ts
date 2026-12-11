import type { Difficulty } from "../../contracts/index.js";
import { COMPILER_REVISION, HARBOR_SCHEMA_VERSION } from "./constants.js";
import { LIVE_APT_SOURCES } from "./live-apt.js";

/**
 * A compiled task besides its files: its candidate's identity, and its tier (audit.ts). A pull
 * request's task names its base commit and PR; a feature's, its base commit and every PR it was
 * built from; a workspace scenario's, the workspace commit its snapshot is; a repository
 * scenario's, the repository commit it starts from.
 */
export type TaskIdentity = {
  readonly taskId: string;
  readonly difficulty: Difficulty;
  readonly repo: string;
} & (
  | { readonly baseCommit: string; readonly sourcePr: number }
  | {
      readonly baseCommit: string;
      readonly feature: { readonly title: string; readonly sourcePrs: readonly number[] };
    }
  | {
      readonly scenario: { readonly title: string } & (
        | { readonly workspaceCommit: string; readonly greenfield?: true }
        | { readonly baseCommit: string }
      );
    }
);

/**
 * A scenario's metadata. A workspace scenario's `source` is "scenario", which public downloads
 * read to pack its small workspace (task-archive.ts); a repository scenario's snapshot is a whole
 * repository, packed like a PR task's.
 */
function scenarioMetadata(scenario: Extract<TaskIdentity, { scenario: unknown }>["scenario"]) {
  return "workspaceCommit" in scenario
    ? {
        source: "scenario",
        scenario_title: scenario.title,
        workspace_commit: scenario.workspaceCommit,
        ...(scenario.greenfield ? { greenfield: true } : {}),
      }
    : {
        source: "repository_scenario",
        scenario_title: scenario.title,
        base_commit: scenario.baseCommit,
      };
}

function greenfield(task: TaskIdentity): boolean {
  return (
    "scenario" in task && "workspaceCommit" in task.scenario && task.scenario.greenfield === true
  );
}

/** Every task's limits; an author fits its Dockerfile and tests to them. */
export const TASK_LIMITS = {
  buildSeconds: 1500,
  testsSeconds: 1800,
  cpus: 4,
  memoryMb: 8192,
  storageMb: 20480,
} as const;

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlValue(value: string | number | boolean | readonly number[]): string {
  if (Array.isArray(value)) return `[${value.join(", ")}]`;
  return typeof value === "string" ? tomlString(value) : String(value);
}

/** What the task was built from, as its metadata records it. */
function sourceMetadata(task: TaskIdentity) {
  if ("scenario" in task) return scenarioMetadata(task.scenario);
  if ("feature" in task)
    return {
      source: "feature",
      feature_title: task.feature.title,
      base_commit: task.baseCommit,
      source_prs: task.feature.sourcePrs,
    };
  return { base_commit: task.baseCommit, source_pr: task.sourcePr };
}

function taskDescription(task: TaskIdentity): string {
  if ("scenario" in task)
    return greenfield(task)
      ? `Build the app: ${task.scenario.title}`
      : `Handle the scenario: ${task.scenario.title}`;
  if ("feature" in task) return `Build the feature: ${task.feature.title}`;
  return `Reproduce ${task.taskId} from its authentic engineer request.`;
}

function taskKeywords(task: TaskIdentity): string[] {
  if ("scenario" in task)
    return greenfield(task) ? ["greenfield", "selfbench"] : ["scenario", "selfbench"];
  if ("feature" in task) return ["software-engineering", "feature", "private-swe", "selfbench"];
  return ["software-engineering", "private-swe", "selfbench"];
}

export function taskToml(task: TaskIdentity): string {
  const metadata = {
    selfbench_task_id: task.taskId,
    difficulty: task.difficulty,
    repo: task.repo,
    ...sourceMetadata(task),
    compiler_revision: COMPILER_REVISION,
  };
  const limits = [
    `build_timeout_sec = ${TASK_LIMITS.buildSeconds}.0`,
    `cpus = ${TASK_LIMITS.cpus}`,
    `memory_mb = ${TASK_LIMITS.memoryMb}`,
    `storage_mb = ${TASK_LIMITS.storageMb}`,
  ];
  const isGreenfield = greenfield(task);
  // Untrusted agent-authored code runs during verification: standard tasks get zero network
  // egress, and greenfield tasks reach only package registries (populated by assertHostSafeTask).
  const verifierNetwork = isGreenfield
    ? ['network_mode = "allowlist"', "allowed_hosts = []"]
    : ['network_mode = "no-network"'];
  return `${[
    `schema_version = ${tomlString(HARBOR_SCHEMA_VERSION)}`,
    'artifacts = ["/opt/selfbench/agent.patch", "/opt/selfbench/agent-base"]',
    "",
    "[task]",
    `name = ${tomlString(`selfbench/${task.taskId}`)}`,
    'version = "1.0.0"',
    `description = ${tomlString(taskDescription(task))}`,
    `keywords = [${taskKeywords(task).map(tomlString).join(", ")}, ${tomlString(task.difficulty)}]`,
    "",
    "[metadata]",
    ...Object.entries(metadata).map(([key, value]) => `${key} = ${tomlValue(value)}`),
    "",
    // Each run gives the agent its time (prepareHarborRun), so the task sets none.
    "[agent]",
    'user = "root"',
    'network_mode = "allowlist"',
    // The evaluation supplies its selected provider hosts through --allow-agent-host, and a
    // greenfield task's package registries come from run policy too (task-safety.ts).
    "allowed_hosts = []",
    "",
    "[verifier]",
    `timeout_sec = ${TASK_LIMITS.testsSeconds}.0`,
    'user = "root"',
    'environment_mode = "separate"',
    ...verifierNetwork,
    "",
    "[[verifier.collect]]",
    'service = "main"',
    'user = "root"',
    "timeout_sec = 300.0",
    `command = ${tomlString(COLLECT_AGENT_PATCH)}`,
    "",
    "[environment]",
    'network_mode = "public"',
    ...limits,
    "",
    "[verifier.environment]",
    ...verifierNetwork,
    ...limits,
  ].join("\n")}\n`;
}
// The agent runs as root, so it can reach base.git. The hook records the baseline's history as
// tree ids (post-setup, then snapshot); the verifier checks it against its own untouched HEAD.
const BASE_GIT = "git --git-dir=/opt/selfbench/base.git --work-tree=/app";
const COLLECT_AGENT_PATCH = [
  `${BASE_GIT} log --format=%T HEAD > /opt/selfbench/agent-base`,
  `${BASE_GIT} add -A`,
  `${BASE_GIT} diff --cached --binary HEAD > /opt/selfbench/agent.patch`,
].join(" && ");

const AGENT_LAYER = `COPY smoke.sh services.sh /opt/selfbench-environment/
RUN chmod 755 /opt/selfbench-environment/smoke.sh /opt/selfbench-environment/services.sh \\
    && git -C /app add -A \\
    && git -C /app -c core.hooksPath=/dev/null commit -qm selfbench-setup --allow-empty --no-verify \\
    && mkdir -p /opt/selfbench \\
    && cp -a /app/.git /opt/selfbench/base.git
WORKDIR /app
`;

const VERIFIER_LAYER = `RUN useradd --create-home --shell /bin/bash verifier \\
    && mkdir -p /opt/selfbench \\
    && chmod 700 /opt/selfbench
ENV HOME=/home/verifier
COPY runtime/ run-tests.sh services.sh /opt/selfbench-runtime/
RUN chown -R root:root /opt/selfbench-runtime && chmod 755 /opt/selfbench-runtime && chmod 644 /opt/selfbench-runtime/*
COPY test.patch test.sh /tests/
RUN chmod 700 /tests && chmod 600 /tests/test.patch && chmod +x /tests/test.sh
WORKDIR /app
`;

export function agentDockerfile(authored: string): string {
  // The post-setup tree is committed as the baseline for agent.patch, so files that the author's
  // setup creates and does not gitignore never land in the agent's diff and never collide with
  // the verifier image, built from the same Dockerfile. The agent runs as root with the HOME and
  // caches the Dockerfile left. Only this image runs smoke.sh, in the agent phase; services.sh is
  // here for smoke and the agent to start the task's services themselves.
  return `${baseDockerfile(authored)}\n${AGENT_LAYER}`;
}

export function verifierDockerfile(authored: string): string {
  return `${baseDockerfile(authored)}\n${VERIFIER_LAYER}`;
}

/** Final agent image baked directly on top of a prebuilt base image digest. */
export function agentLayerDockerfile(baseImage: string): string {
  return `FROM ${baseImage}\n${AGENT_LAYER}`;
}

/** Final verifier image baked directly on top of a prebuilt base image digest. */
export function verifierLayerDockerfile(baseImage: string): string {
  return `FROM ${baseImage}\n${VERIFIER_LAYER}`;
}

/**
 * The author's Dockerfile, with apt back on its live mirrors (LIVE_APT_SOURCES), then the snapshot
 * it unpacked into /app committed as the base, which the setup it ran leaves as uncommitted
 * changes. Both images share this, and generation checks run directly on it until acceptance bakes
 * the final agent and verifier pair on top.
 */
export function baseDockerfile(authored: string): string {
  const fail = (problem: string) => `{ echo ${JSON.stringify(problem)} >&2; exit 1; }`;
  return `${authored.trimEnd()}
USER root
ENTRYPOINT []
RUN ${LIVE_APT_SOURCES}
COPY repo.tar.gz /tmp/selfbench-repo.tar.gz
RUN for tool in bash git pkill runuser tar useradd; do \\
      command -v "$tool" >/dev/null || ${fail("SelfBench needs $tool in the image")}; \\
    done \\
    && if [ -e /app/.git ]; then ${fail("/app/.git must not exist: SelfBench versions /app itself")}; fi \\
    && mkdir /tmp/selfbench-repo \\
    && tar -xzf /tmp/selfbench-repo.tar.gz -C /tmp/selfbench-repo \\
    && git -C /app init -q \\
    && git -C /app config user.email selfbench@local \\
    && git -C /app config user.name selfbench \\
    && git -C /app --work-tree=/tmp/selfbench-repo add -A \\
    && git -C /app -c core.hooksPath=/dev/null commit -qm base --no-verify \\
    && if [ "$(git -C /app ls-files --deleted | wc -l)" -eq "$(git -C /app ls-files | wc -l)" ]; then ${fail("/app holds none of repo.tar.gz: unpack it with ADD repo.tar.gz /app/")}; fi \\
    && rm -rf /tmp/selfbench-repo /tmp/selfbench-repo.tar.gz
WORKDIR /app`;
}
