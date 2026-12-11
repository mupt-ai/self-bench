import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApplicationFailure } from "@temporalio/common";
import { parse, stringify } from "smol-toml";
import { trialTimeouts } from "../../contracts/agent-limit.js";
import { isRecord } from "../../lib/util.js";
import { hostVariableRefusal } from "./host-variables.js";
import {
  guardHarborOutput,
  type HarborOutputGuard,
  HarborOutputLimitError,
} from "./output-guard.js";

/**
 * A task bundle reaches the worker from a sandbox, so the worker treats it as untrusted. Harbor
 * runs on the worker with provider credentials in its environment and copies host values into the
 * sandbox wherever a task asks for them: `${VAR}` in any `env` table of task.toml, and any `$VAR`
 * a `docker-compose.yaml` mentions (Modal's compose mode). The SelfBench compiler never emits
 * either; a bundle that does was not compiled by it and is refused before Harbor reads it.
 */
export class UnsafeHarborTaskError extends Error {
  constructor(message: string) {
    super(`task bundle refused: ${message}`);
    this.name = "UnsafeHarborTaskError";
  }
}

const TASK_TOML_MAX_BYTES = 64 * 1024;
const COMPOSE_MAX_BYTES = 256 * 1024;
/**
 * Keys whose values Harbor resolves against the host environment or acts on outside the sandbox.
 * Harbor ignores keys it does not know, so only these matter; older bundles keep their other keys.
 * `docker_image` is set only by SelfBench (see registry-pull.ts), after this check: a run that can
 * pull task images would pull whatever image a bundle named.
 */
const HOST_KEYS = new Set(["env", "mcp_servers", "steps", "skills_dir", "docker_image"]);
/** Host values that are paths or locale, never credentials; compose may mention them. */
const HARMLESS_VARIABLES = new Set(["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL"]);
/** Harbor's own pattern for the host variables a compose file pulls in. */
const COMPOSE_REFERENCE =
  /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}|\$([A-Za-z_][A-Za-z0-9_]*)\b/g;

/** A task or trial that attacks the worker fails outright inside an activity; a retry repeats it. */
export function refuseWithoutRetry(error: unknown): never {
  if (error instanceof UnsafeHarborTaskError || error instanceof HarborOutputLimitError)
    throw ApplicationFailure.nonRetryable(error.message, error.name);
  throw error;
}

/**
 * Readies one Harbor run under `root` (whose `jobs/` holds its output): checks the task, gives
 * its agent `agentSeconds` (a solver's default for the generation gates' oracle and smoke agents),
 * and guards the output directories. Harbor stages sandbox downloads in TMPDIR, so the run gets
 * its own under `root` where the guard sees them. A `published` task (from Harbor's registry) runs
 * exactly as published: it is checked but never rewritten, so it keeps its own limits.
 */
export async function prepareHarborRun(
  taskDirectory: string,
  root: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  agentSeconds = trialTimeouts().agentSeconds,
  { published = false }: { published?: boolean } = {},
): Promise<{ env: NodeJS.ProcessEnv; guard: HarborOutputGuard }> {
  const scratch = join(root, "tmp");
  await mkdir(scratch, { recursive: true });
  const child = { ...env, TMPDIR: scratch };
  if (published) await assertHostSafePublishedTask(taskDirectory, child);
  else await assertHostSafeTask(taskDirectory, child, agentSeconds);
  return {
    env: child,
    guard: guardHarborOutput([join(root, "jobs"), scratch], signal),
  };
}

/**
 * Refuses a task that would pull host environment into the sandbox, and rewrites task.toml from
 * the parsed value so Harbor reads exactly what was checked. Agent time and network access are
 * run policy, not task content: this also backfills older bundles with baked-in provider hosts
 * or public verifier egress. Harbor merges the trial's --allow-agent-host entries into the agent
 * allowlist, which is empty except for a greenfield task's package registries. Standard
 * verifiers run with no network egress; greenfield verifiers reach only package registries.
 */
export async function assertHostSafeTask(
  taskDirectory: string,
  harborEnv: NodeJS.ProcessEnv,
  agentSeconds: number,
): Promise<void> {
  const config = await readTaskConfig(taskDirectory);
  rejectHostKeys(config, "");
  const extraHostsEnv =
    harborEnv.SELFBENCH_EXTRA_PACKAGE_HOSTS !== undefined ? harborEnv : process.env;
  const isGreenfield = greenfieldTask(config);
  const packageHosts = isGreenfield
    ? [...new Set([...PACKAGE_REGISTRY_HOSTS, ...extraPackageRegistryHosts(extraHostsEnv)])]
    : [];
  config.agent = {
    ...(isRecord(config.agent) ? config.agent : {}),
    timeout_sec: agentSeconds,
    network_mode: "allowlist",
    allowed_hosts: packageHosts,
  };
  config.verifier = lockVerifierNetwork(
    isRecord(config.verifier) ? config.verifier : {},
    isGreenfield,
    packageHosts,
  );
  await writeFile(join(taskDirectory, "task.toml"), stringify(config));
  await assertHostSafeCompose(taskDirectory, harborEnv);
}

/**
 * Strips public internet egress from a SelfBench verifier table and its separate environment:
 * standard tasks run offline (`no-network`) and greenfield tasks reach only package registries.
 */
function lockVerifierNetwork(
  verifier: Record<string, unknown>,
  isGreenfield: boolean,
  packageHosts: string[],
): Record<string, unknown> {
  const apply = (table: Record<string, unknown>): Record<string, unknown> => {
    const next = { ...table };
    if (isGreenfield) {
      next.network_mode = "allowlist";
      next.allowed_hosts = [...packageHosts];
    } else {
      next.network_mode = "no-network";
      delete next.allowed_hosts;
    }
    return next;
  };
  const next = apply(verifier);
  if (isRecord(verifier.environment)) next.environment = apply(verifier.environment);
  return next;
}

/** Whether `config` runs verification in a separate environment, enabling decoupled grading. */
export function hasSeparateVerifier(config: Record<string, unknown>): boolean {
  return isRecord(config.verifier) && config.verifier.environment_mode === "separate";
}

/**
 * Refuses a task from Harbor's registry that would pull host environment into the sandbox, and
 * changes nothing in it. A published task runs as its authors wrote it, so every task.toml key is
 * allowed (`mcp_servers`, `skills_dir`, `steps`, its own prebuilt `docker_image`, for which no
 * SelfBench pull grant is made, registry-pull.ts). What stays refused is reading the host's
 * variables: its `env` tables may hold literal values, the judge variables a run fills from the
 * benchmark's judge credential (host-variables.ts), and other variables with defaults, which apply
 * since runs never set them.
 */
export async function assertHostSafePublishedTask(
  taskDirectory: string,
  harborEnv: NodeJS.ProcessEnv,
): Promise<void> {
  const config = await readTaskConfig(taskDirectory);
  const refusal = hostVariableRefusal(config);
  if (refusal) throw new UnsafeHarborTaskError(refusal);
  await assertHostSafeCompose(taskDirectory, harborEnv);
}

/**
 * What a greenfield agent and verifier may install a stack from, by ecosystem: the registries of
 * the runtimes the task image carries (Node, Python, Go, a JDK) and the hosts their installs
 * download from (toolchains, native prebuilds, module archives). Package and download hosts only,
 * so neither agent nor untrusted code during verification can browse the web or exfiltrate data.
 */
const PACKAGE_REGISTRY_HOSTS = [
  // Node: npm, Yarn, pnpm and Bun installs; node-gyp headers; Prisma engines; JSR.
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "nodejs.org",
  "binaries.prisma.sh",
  "jsr.io",
  // Python: pip and uv.
  "pypi.org",
  "files.pythonhosted.org",
  // Go: module zips are served from Google Cloud Storage.
  "proxy.golang.org",
  "sum.golang.org",
  "storage.googleapis.com",
  "go.dev",
  "dl.google.com",
  // JVM: Maven Central and Gradle.
  "repo.maven.apache.org",
  "repo1.maven.org",
  "plugins.gradle.org",
  "services.gradle.org",
  "downloads.gradle.org",
  // Release assets, source archives and git dependencies: native prebuilds, uv's Pythons.
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
] as const;

const HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/**
 * Additional package registry hostnames an operator allows greenfield agents to reach
 * (`SELFBENCH_EXTRA_PACKAGE_HOSTS`, comma-separated), e.g. internal Artifactory or CodeArtifact
 * mirrors on private networks.
 */
function extraPackageRegistryHosts(env: NodeJS.ProcessEnv): string[] {
  const raw = env.SELFBENCH_EXTRA_PACKAGE_HOSTS?.trim();
  if (!raw) return [];
  const hosts: string[] = [];
  for (const part of raw.split(",")) {
    const host = part.trim().toLowerCase();
    if (!host) continue;
    if (!HOSTNAME_PATTERN.test(host)) {
      throw new Error(`invalid hostname in SELFBENCH_EXTRA_PACKAGE_HOSTS: ${host}`);
    }
    hosts.push(host);
  }
  return hosts;
}

/**
 * Whether Harbor gives a published task's agent the public network: its `[agent]` mode when it
 * sets one, else its environment's, which defaults to public (and the deprecated
 * `allow_internet = false` makes no-network). SelfBench's own tasks are always an allowlist
 * (assertHostSafeTask). Harbor leaves a harness's web tools on exactly when this holds.
 */
export function publicAgentNetwork(config: Record<string, unknown>): boolean {
  const agent = isRecord(config.agent) ? config.agent : {};
  const environment = isRecord(config.environment) ? config.environment : {};
  if (typeof agent.network_mode === "string") return agent.network_mode === "public";
  if (typeof environment.network_mode === "string") return environment.network_mode === "public";
  return environment.allow_internet !== false;
}

/** SelfBench's compiler marks a greenfield task in its metadata (render.ts); authors can't. */
function greenfieldTask(config: Record<string, unknown>): boolean {
  return isRecord(config.metadata) && config.metadata.greenfield === true;
}

export async function readTaskConfig(taskDirectory: string): Promise<Record<string, unknown>> {
  const raw = await readFile(join(taskDirectory, "task.toml"));
  if (raw.byteLength > TASK_TOML_MAX_BYTES)
    throw new UnsafeHarborTaskError("task.toml is too large");
  let config: unknown;
  try {
    config = parse(raw.toString("utf8"));
  } catch {
    throw new UnsafeHarborTaskError("task.toml does not parse");
  }
  if (!isRecord(config)) throw new UnsafeHarborTaskError("task.toml is not a table");
  return config;
}

async function assertHostSafeCompose(
  taskDirectory: string,
  harborEnv: NodeJS.ProcessEnv,
): Promise<void> {
  for (const compose of await composeFiles(taskDirectory)) {
    if ((await stat(compose)).size > COMPOSE_MAX_BYTES)
      throw new UnsafeHarborTaskError("a compose file is too large");
    const text = await readFile(compose, "utf8");
    for (const match of text.matchAll(COMPOSE_REFERENCE)) {
      const name = match[1] ?? match[2] ?? "";
      if (harborEnv[name] !== undefined && !HARMLESS_VARIABLES.has(name)) {
        throw new UnsafeHarborTaskError(`a compose file references the host variable ${name}`);
      }
    }
  }
}

function rejectHostKeys(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) rejectHostKeys(item, `${path}[${index}]`);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const at = path ? `${path}.${key}` : key;
    // Metadata is free-form and Harbor only records it.
    if (at === "metadata") continue;
    if (HOST_KEYS.has(key)) throw new UnsafeHarborTaskError(`task.toml sets ${at}`);
    rejectHostKeys(child, at);
  }
}

async function composeFiles(taskDirectory: string): Promise<string[]> {
  const entries = await readdir(taskDirectory, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile() && /compose\.ya?ml$/i.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}
