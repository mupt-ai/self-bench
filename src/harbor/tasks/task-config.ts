import { access, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parse } from "smol-toml";
import { AGENT_MINUTES } from "../../contracts/agent-limit.js";
import { isRecord } from "../../lib/util.js";
import type { NetworkPolicy, TaskImageSource, TaskResources } from "../sandboxes/types.js";

import { resolveCollectCommand } from "./collect-patch.js";

const DEFAULT_BUILD_TIMEOUT_SEC = 600;
const DEFAULT_VERIFIER_TIMEOUT_SEC = 600;
const ENV_TEMPLATE = /^\$\{([^}:]+)(?::-(.*))?\}$/s;

export interface McpServerConfig {
  readonly name: string;
  readonly transport: "stdio" | "sse" | "streamable-http";
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
}

interface CollectCommand {
  readonly command: string;
  readonly user?: string;
  readonly timeoutSec: number;
}

export interface ParsedTask {
  readonly name: string;
  readonly directory: string;
  readonly instruction: string;
  readonly config: Record<string, unknown>;
  readonly agentTimeoutSec: number;
  readonly agentUser?: string;
  readonly verifierTimeoutSec: number;
  readonly verifierUser?: string;
  readonly verifierMode: "shared" | "separate";
  readonly verifierEnvConfig: Readonly<Record<string, string>>;
  readonly verifierCollect: readonly CollectCommand[];
  readonly agentSource: TaskImageSource;
  readonly verifierSource?: TaskImageSource;
  readonly verifierTestsBundled: boolean;
  readonly artifactPaths: readonly string[];
  readonly mcpServers: readonly McpServerConfig[];
}

function num(table: Record<string, unknown>, key: string): number | undefined {
  const val = table[key];
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : undefined;
}
function str(table: Record<string, unknown>, key: string): string | undefined {
  const val = table[key];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}
function strArray(table: Record<string, unknown>, key: string): string[] {
  const val = table[key];
  return Array.isArray(val)
    ? val.filter((v): v is string => typeof v === "string" && !!v.trim())
    : [];
}
function envTable(table: Record<string, unknown>): Record<string, string> {
  const raw = isRecord(table.env) ? table.env : {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === "string") result[k] = v;
  return result;
}
function parseResources(envSection: Record<string, unknown>): TaskResources {
  const cpus = num(envSection, "cpus");
  const memoryMb = num(envSection, "memory_mb") ?? num(envSection, "memory");
  const storageMb = num(envSection, "storage_mb") ?? num(envSection, "storage");
  const gpus = num(envSection, "gpus");
  return {
    ...(cpus !== undefined ? { cpus } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(storageMb !== undefined ? { storageMb } : {}),
    ...(gpus !== undefined ? { gpus } : {}),
  };
}
function parseMcpServers(envSection: Record<string, unknown>): McpServerConfig[] {
  if (!Array.isArray(envSection.mcp_servers)) return [];
  const servers: McpServerConfig[] = [];
  for (const raw of envSection.mcp_servers) {
    if (!isRecord(raw) || typeof raw.name !== "string") continue;
    const transport =
      raw.transport === "stdio" || raw.transport === "sse" || raw.transport === "streamable-http"
        ? raw.transport
        : "stdio";
    servers.push({
      name: raw.name,
      transport,
      ...(typeof raw.command === "string" ? { command: raw.command } : {}),
      ...(Array.isArray(raw.args)
        ? { args: raw.args.filter((a): a is string => typeof a === "string") }
        : {}),
      ...(typeof raw.url === "string" ? { url: raw.url } : {}),
    });
  }
  return servers;
}
function parseArtifacts(config: Record<string, unknown>): string[] {
  const paths = new Set<string>(["/logs/artifacts"]);
  if (Array.isArray(config.artifacts)) {
    for (const item of config.artifacts) {
      if (typeof item === "string" && item.trim()) paths.add(item.trim());
      else if (isRecord(item) && typeof item.path === "string" && item.path.trim()) {
        paths.add(item.path.trim());
      }
    }
  }
  return [...paths];
}
function parseCollectCommands(verifierSection: Record<string, unknown>): CollectCommand[] {
  if (!Array.isArray(verifierSection.collect)) return [];
  const commands: CollectCommand[] = [];
  for (const raw of verifierSection.collect) {
    if (!isRecord(raw) || typeof raw.command !== "string" || !raw.command.trim()) continue;
    const user = str(raw, "user");
    commands.push({
      command: resolveCollectCommand(raw.command),
      ...(user ? { user } : {}),
      timeoutSec: num(raw, "timeout_sec") ?? 300,
    });
  }
  return commands;
}

/** Loads a Harbor-format task directory (`task.toml` + `instruction.md`). */
export async function loadTask(
  taskDirectory: string,
  extraInstructions: readonly string[] = [],
): Promise<ParsedTask> {
  const rawToml = await readFile(join(taskDirectory, "task.toml"), "utf8");
  const parsed = parse(rawToml);
  const config = isRecord(parsed) ? parsed : {};
  const taskSection = isRecord(config.task) ? config.task : {};
  const envSection = isRecord(config.environment) ? config.environment : {};
  const agentSection = isRecord(config.agent) ? config.agent : {};
  const verifierSection = isRecord(config.verifier) ? config.verifier : {};
  const verifierEnvSection = isRecord(verifierSection.environment)
    ? verifierSection.environment
    : undefined;

  const baseInstruction = await readFile(join(taskDirectory, "instruction.md"), "utf8").catch(
    () => "",
  );
  const instruction = [baseInstruction.trimEnd(), ...extraInstructions.map((s) => s.trim())]
    .filter(Boolean)
    .join("\n\n");

  const name = str(taskSection, "name") ?? basename(taskDirectory);
  const agentImage = str(envSection, "docker_image");
  const agentWorkdir = str(envSection, "workdir");
  const agentDefaultUser = str(envSection, "user");
  const agentSource: TaskImageSource = {
    ...(agentImage ? { dockerImage: agentImage } : {}),
    contextDir: join(taskDirectory, "environment"),
    taskName: name,
    resources: parseResources(envSection),
    buildTimeoutSec: num(envSection, "build_timeout_sec") ?? DEFAULT_BUILD_TIMEOUT_SEC,
    ...(agentWorkdir ? { workdir: agentWorkdir } : {}),
    ...(agentDefaultUser ? { defaultUser: agentDefaultUser } : {}),
  };

  const testsDockerfileExists = await access(join(taskDirectory, "tests", "Dockerfile")).then(
    () => true,
    () => false,
  );
  const verifierDockerImage = verifierEnvSection
    ? str(verifierEnvSection, "docker_image")
    : undefined;
  const explicitMode = str(verifierSection, "environment_mode");
  const verifierMode: "shared" | "separate" =
    explicitMode === "separate" ||
    (explicitMode !== "shared" && (testsDockerfileExists || verifierDockerImage !== undefined))
      ? "separate"
      : "shared";
  const verifierTestsBundled =
    verifierMode === "separate" && (testsDockerfileExists || verifierDockerImage !== undefined);

  let verifierSource: TaskImageSource | undefined;
  if (verifierMode === "separate") {
    const effectiveImage = verifierDockerImage ?? (!testsDockerfileExists ? agentImage : undefined);
    const mergedEnv = { ...envSection, ...(verifierEnvSection ?? {}) };
    const vWorkdir = str(mergedEnv, "workdir");
    const vUser = str(mergedEnv, "user");
    verifierSource = {
      ...(effectiveImage ? { dockerImage: effectiveImage } : {}),
      contextDir: testsDockerfileExists
        ? join(taskDirectory, "tests")
        : join(taskDirectory, "environment"),
      taskName: `${name}-verifier`,
      resources: parseResources(mergedEnv),
      buildTimeoutSec: num(mergedEnv, "build_timeout_sec") ?? DEFAULT_BUILD_TIMEOUT_SEC,
      ...(vWorkdir ? { workdir: vWorkdir } : {}),
      ...(vUser ? { defaultUser: vUser } : {}),
    };
  }

  const agentUser = str(agentSection, "user");
  const verifierUser = str(verifierSection, "user");
  return {
    name,
    directory: taskDirectory,
    instruction,
    config,
    agentTimeoutSec: num(agentSection, "timeout_sec") ?? AGENT_MINUTES * 60,
    ...(agentUser ? { agentUser } : {}),
    verifierTimeoutSec: num(verifierSection, "timeout_sec") ?? DEFAULT_VERIFIER_TIMEOUT_SEC,
    ...(verifierUser ? { verifierUser } : {}),
    verifierMode,
    verifierEnvConfig: envTable(verifierSection),
    verifierCollect: parseCollectCommands(verifierSection),
    agentSource,
    ...(verifierSource ? { verifierSource } : {}),
    verifierTestsBundled,
    artifactPaths: parseArtifacts(config),
    mcpServers: parseMcpServers(envSection),
  };
}

export function isReviewTask(config: Record<string, unknown>) {
  return isRecord(config.metadata) && config.metadata.source === "code_review";
}

/** Resolves the agent phase network policy from task.toml + trial extra allowed hosts. */
export function resolveAgentNetwork(
  config: Record<string, unknown>,
  extraAllowedHosts: readonly string[] = [],
): NetworkPolicy {
  const agent = isRecord(config.agent) ? config.agent : {};
  const environment = isRecord(config.environment) ? config.environment : {};
  // Review agents use an out-of-container model loop. Never add even provider
  // or judge addresses to the sandbox, including on a private Harbor import.
  if (isReviewTask(config)) return { mode: "no-network" };
  const mode = str(agent, "network_mode") ?? str(environment, "network_mode");
  if (mode === "public") return { mode: "public" };
  if (mode === "no-network" || (mode === undefined && environment.allow_internet === false)) {
    return extraAllowedHosts.length > 0
      ? { mode: "allowlist", allowedHosts: [...new Set(extraAllowedHosts)] }
      : { mode: "no-network" };
  }
  if (mode === "allowlist") {
    const hosts = [
      ...strArray(environment, "allowed_hosts"),
      ...strArray(agent, "allowed_hosts"),
      ...extraAllowedHosts,
    ];
    return { mode: "allowlist", allowedHosts: [...new Set(hosts)] };
  }
  return { mode: "public" };
}

/** Resolves the verifier phase network policy from task.toml. */
export function resolveVerifierNetwork(config: Record<string, unknown>): NetworkPolicy {
  const verifier = isRecord(config.verifier) ? config.verifier : {};
  const verifierEnv = isRecord(verifier.environment) ? verifier.environment : {};
  const environment = isRecord(config.environment) ? config.environment : {};
  const mode =
    str(verifierEnv, "network_mode") ??
    str(verifier, "network_mode") ??
    str(environment, "network_mode");
  if (mode === "no-network") return { mode: "no-network" };
  if (mode === "allowlist") {
    const hosts = [
      ...strArray(verifierEnv, "allowed_hosts"),
      ...strArray(verifier, "allowed_hosts"),
    ];
    return { mode: "allowlist", allowedHosts: [...new Set(hosts)] };
  }
  if (mode === undefined && environment.allow_internet === false) return { mode: "no-network" };
  return { mode: "public" };
}

/** Resolves `[verifier.env]` + explicit `KEY=VALUE` entries without reading host worker env. */
export function resolveVerifierEnv(
  verifierEnvConfig: Readonly<Record<string, string>>,
  verifierEnvEntries: readonly string[] = [],
): Record<string, string> {
  const explicit: Record<string, string> = {};
  for (const entry of verifierEnvEntries) {
    const eq = entry.indexOf("=");
    if (eq > 0) explicit[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  const resolved: Record<string, string> = {};
  for (const [key, raw] of Object.entries(verifierEnvConfig)) {
    if (explicit[key] !== undefined) resolved[key] = explicit[key];
    else {
      const match = ENV_TEMPLATE.exec(raw);
      if (!match) resolved[key] = raw;
      else if (explicit[match[1] ?? ""] !== undefined)
        resolved[key] = explicit[match[1] ?? ""] as string;
      else if (match[2] !== undefined) resolved[key] = match[2];
    }
  }
  return { ...resolved, ...explicit };
}
