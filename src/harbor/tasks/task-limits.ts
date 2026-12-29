import { parse, stringify } from "smol-toml";
import { AGENT_MINUTES } from "../../contracts/agent-limit.js";
import { siteHost, type TaskLimitEdits, type TaskLimits } from "../../contracts/task-limits.js";
import { isRecord } from "../../lib/util.js";
import { requestedResources } from "../../sandbox/resources.js";
import {
  extraPackageRegistryHosts,
  PACKAGE_REGISTRY_HOSTS,
  REGISTRY_HOSTS_WITHOUT_GITHUB,
} from "./package-hosts.js";

/**
 * Marks, in `[metadata]`, a task.toml whose time limits and sites are meant as written. The
 * compiler and an edit write it; a file without it is older, from when a run set both itself.
 */
export const EXPLICIT_LIMITS = "explicit_limits";

type Table = Record<string, unknown>;
const table = (value: unknown): Table => (isRecord(value) ? value : {});
const hostsIn = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((host): host is string => typeof host === "string") : [];

/** Harbor's own verifier limit, for a task.toml that sets none. */
const HARBOR_TEST_SECONDS = 600;

/** Whether `config` says its own time limits and sites (EXPLICIT_LIMITS). */
export const explicitLimits = (config: Table) => table(config.metadata)[EXPLICIT_LIMITS] === true;

/** SelfBench's compiler marks a greenfield task in its metadata (render.ts). */
const greenfield = (config: Table) => table(config.metadata).greenfield === true;

/**
 * The sites an older task's tests reach. Until 2026-12-11 grading had the public network, and some
 * tests install packages, so those tasks keep the package registries, but not GitHub, which holds
 * the change each task came from. No task gets the open internet.
 */
function olderTestHosts(config: Table): readonly string[] {
  if (greenfield(config)) return PACKAGE_REGISTRY_HOSTS;
  return networkOf(config).network_mode === "public" ? REGISTRY_HOSTS_WITHOUT_GITHUB : [];
}

/** The verifier table that decides its network: its environment's when that sets a mode. */
function networkOf(config: Table): Table {
  const verifier = table(config.verifier);
  const environment = table(verifier.environment);
  return environment.network_mode === undefined ? verifier : environment;
}

/** The sites a task.toml that says them lists: `public` still means the registries alone. */
function statedHosts(network: Table): readonly string[] {
  if (network.network_mode === "public") return REGISTRY_HOSTS_WITHOUT_GITHUB;
  return network.network_mode === "allowlist" ? hostsIn(network.allowed_hosts) : [];
}

/**
 * The limits a SelfBench-built task runs with: its task.toml's, with `edits` over them. A task.toml
 * from before it said them (EXPLICIT_LIMITS) gets what every run gave it: 40 agent minutes, no
 * sites for the agent, and olderTestHosts for the tests.
 */
export function limitsOf(config: Table, edits: TaskLimitEdits = {}): TaskLimits {
  const { addedTestHosts = [], ...changed } = edits;
  const explicit = explicitLimits(config);
  const agent = table(config.agent);
  const seconds = (value: unknown, fallback: number) =>
    typeof value === "number" && value > 0 ? value : fallback;
  const { cpus = 1, memoryMb = 2048, storageMb = 10240 } = requestedResources(config);
  const testHosts = explicit ? statedHosts(networkOf(config)) : olderTestHosts(config);
  return {
    cpus,
    memoryMb,
    storageMb,
    agentMinutes: explicit ? seconds(agent.timeout_sec, AGENT_MINUTES * 60) / 60 : AGENT_MINUTES,
    testMinutes: seconds(table(config.verifier).timeout_sec, HARBOR_TEST_SECONDS) / 60,
    agentHosts: explicit
      ? [...statedHosts(agent)]
      : greenfield(config)
        ? [...PACKAGE_REGISTRY_HOSTS]
        : [],
    testHosts: [...new Set([...testHosts, ...addedTestHosts])],
    ...changed,
  };
}

/**
 * `config` with its limits written out: what a run reads, and what anyone who opens the task sees.
 * Only the limits change, so whatever else a task.toml may not hold is still there to be refused
 * (task-safety.ts). Doing it again changes nothing.
 */
export function withLimits(config: Table, edits: TaskLimitEdits = {}): Table {
  const limits = limitsOf(config, edits);
  const size = {
    ...(edits.cpus !== undefined ? { cpus: edits.cpus } : {}),
    ...(edits.memoryMb !== undefined ? { memory_mb: edits.memoryMb } : {}),
    ...(edits.storageMb !== undefined ? { storage_mb: edits.storageMb } : {}),
  };
  const verifier = table(config.verifier);
  const network = networkTable(limits.testHosts);
  // A time the file states and nobody changed stays to the second.
  const stated = explicitLimits(config) ? table(config.agent).timeout_sec : undefined;
  const agentSeconds = edits.agentMinutes === undefined ? stated : undefined;
  return {
    ...config,
    metadata: { ...table(config.metadata), [EXPLICIT_LIMITS]: true },
    agent: {
      ...table(config.agent),
      timeout_sec: agentSeconds ?? inSeconds(limits.agentMinutes),
      network_mode: "allowlist",
      allowed_hosts: limits.agentHosts,
    },
    environment: resized(table(config.environment), size),
    verifier: {
      ...withoutHosts(verifier),
      ...(edits.testMinutes !== undefined ? { timeout_sec: inSeconds(edits.testMinutes) } : {}),
      ...network,
      ...(isRecord(verifier.environment)
        ? { environment: { ...resized(withoutHosts(verifier.environment), size), ...network } }
        : {}),
    },
  };
}

/** To the millisecond, as minutes that aren't whole don't multiply back exactly. */
const inSeconds = (minutes: number) => Math.round(minutes * 60_000) / 1000;

const networkTable = (hosts: readonly string[]) =>
  hosts.length > 0
    ? { network_mode: "allowlist", allowed_hosts: [...hosts] }
    : { network_mode: "no-network" };

function withoutHosts({ allowed_hosts: _, ...rest }: Table): Table {
  return rest;
}

/** `memory` and `storage` are Harbor's older names, and it refuses a task whose two disagree. */
function resized(environment: Table, size: Table): Table {
  const next = { ...environment, ...size };
  if (size.memory_mb !== undefined) delete next.memory;
  if (size.storage_mb !== undefined) delete next.storage;
  return next;
}

/**
 * The first site `config` lists that isn't one: a wildcard, an address, or a bare name. The
 * deployment's package mirrors may be any of those, and a task prepared before lists them.
 */
export function invalidSite(config: Table, env: NodeJS.ProcessEnv): string | undefined {
  const { agentHosts, testHosts } = limitsOf(config);
  const mirrors = new Set(extraPackageRegistryHosts(env));
  return [...agentHosts, ...testHosts].find(
    (host) => siteHost(host) !== host && !mirrors.has(host),
  );
}

/**
 * `hosts` with the package mirrors this deployment allows (SELFBENCH_EXTRA_PACKAGE_HOSTS), when
 * they hold a package registry. They are the deployment's, so only a run adds them.
 */
export function withPackageMirrors(hosts: readonly string[], env: NodeJS.ProcessEnv): string[] {
  const registries = new Set<string>(PACKAGE_REGISTRY_HOSTS);
  return hosts.some((host) => registries.has(host))
    ? [...new Set([...hosts, ...extraPackageRegistryHosts(env)])]
    : [...hosts];
}

/** A task.toml's text with its limits written out; unchanged when it doesn't parse. */
export function tomlWithLimits(text: string, edits: TaskLimitEdits = {}): string {
  try {
    return stringify(withLimits(parse(text) as Table, edits));
  } catch {
    return text;
  }
}
