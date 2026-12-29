import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApplicationFailure } from "@temporalio/common";
import { parse, stringify } from "smol-toml";
import type { HarborEnvironment } from "../../contracts/config/providers.js";
import { isRecord } from "../../lib/util.js";
import {
  guardHarborOutput,
  type HarborOutputGuard,
  HarborOutputLimitError,
} from "../runner/output-guard.js";
import { hostVariableRefusal } from "./host-variables.js";
import { invalidSite, withLimits, withPackageMirrors } from "./task-limits.js";
import {
  assertComposeRuns,
  assertSupportedTask,
  UnsupportedHarborTaskError,
} from "./unsupported.js";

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

/** A task we refuse fails outright inside an activity; a retry would only meet it again. */
export function refuseWithoutRetry(error: unknown): never {
  if (
    error instanceof UnsafeHarborTaskError ||
    error instanceof UnsupportedHarborTaskError ||
    error instanceof HarborOutputLimitError
  )
    throw ApplicationFailure.nonRetryable(error.message, error.name);
  throw error;
}

/**
 * Readies one Harbor run under `root` (whose `jobs/` holds its output): checks the task and
 * guards the output directories. Harbor stages sandbox downloads in TMPDIR, so the run gets
 * its own under `root` where the guard sees them. A `published` task (from Harbor's registry) runs
 * exactly as published: it is checked but never rewritten, so it keeps its own limits. A task
 * `sandbox` can't run as written is refused.
 */
export async function prepareHarborRun(
  taskDirectory: string,
  root: string,
  env: NodeJS.ProcessEnv,
  {
    sandbox,
    published = false,
    signal,
  }: { sandbox: HarborEnvironment; published?: boolean; signal?: AbortSignal | undefined },
): Promise<{ env: NodeJS.ProcessEnv; guard: HarborOutputGuard }> {
  const scratch = join(root, "tmp");
  await mkdir(scratch, { recursive: true });
  const child = { ...env, TMPDIR: scratch };
  if (published) await assertHostSafePublishedTask(taskDirectory, child);
  else await assertHostSafeTask(taskDirectory, child);
  await assertComposeRuns(taskDirectory, sandbox);
  return {
    env: child,
    guard: guardHarborOutput([join(root, "jobs"), scratch], signal),
  };
}

/**
 * Refuses a task that would pull host environment into the sandbox, and rewrites task.toml from
 * the parsed value so Harbor reads exactly what was checked, with its limits written out
 * (task-limits.ts): its time and sites are the task's own, and never the open internet. Harbor
 * merges the trial's --allow-agent-host entries, its model's hosts, into the agent's allowlist.
 */
export async function assertHostSafeTask(
  taskDirectory: string,
  harborEnv: NodeJS.ProcessEnv,
): Promise<void> {
  const config = await readTaskConfig(taskDirectory);
  rejectHostKeys(config, "");
  const env = harborEnv.SELFBENCH_EXTRA_PACKAGE_HOSTS !== undefined ? harborEnv : process.env;
  const site = invalidSite(config, env);
  if (site) throw new UnsafeHarborTaskError(`task.toml allows ${site}, which is not a site`);
  const limited = withMirrors(withLimits(config), env);
  await writeFile(join(taskDirectory, "task.toml"), stringify(limited));
  await assertHostSafeCompose(taskDirectory, harborEnv);
}

/** Adds the deployment's package mirrors to every table of `config` that lists a registry. */
function withMirrors(config: Record<string, unknown>, env: NodeJS.ProcessEnv) {
  const mirrored = (value: unknown): unknown => {
    if (!isRecord(value)) return value;
    const { allowed_hosts: hosts, environment } = value;
    return {
      ...value,
      ...(Array.isArray(hosts)
        ? { allowed_hosts: withPackageMirrors(hosts as string[], env) }
        : {}),
      ...(environment !== undefined ? { environment: mirrored(environment) } : {}),
    };
  };
  return { ...config, agent: mirrored(config.agent), verifier: mirrored(config.verifier) };
}

/** Whether `config` runs verification in a separate environment, enabling decoupled grading. */
export function hasSeparateVerifier(config: Record<string, unknown>): boolean {
  return isRecord(config.verifier) && config.verifier.environment_mode === "separate";
}

/**
 * Refuses a task from Harbor's registry that would pull host environment into the sandbox, and
 * changes nothing in it. A published task runs as its authors wrote it, so it may set keys ours
 * can't (`mcp_servers`, its own prebuilt `docker_image`, for which no SelfBench pull grant is made,
 * registry-pull.ts), but not ones our runner lacks (unsupported.ts). Also refused is reading the
 * host's variables: its `env` tables may hold literal values, the judge variables a run fills from the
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
  assertSupportedTask(config);
  await assertHostSafeCompose(taskDirectory, harborEnv);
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
