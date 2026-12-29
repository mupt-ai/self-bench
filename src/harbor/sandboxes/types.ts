import { createHash } from "node:crypto";
import type { HarborEnvironment } from "../../contracts/config/providers.js";
import { shellQuote } from "../../lib/util.js";

export const SANDBOX_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const SANDBOX_IDLE_MS = 20 * 60 * 1000;
export const E2B_TEMPLATE_SUFFIX = "-sb1";
export const IMAGE_ENV_PROFILE_PATH = "/etc/profile.d/selfbench-image-env.sh";

export type NetworkPolicy =
  | { readonly mode: "public" }
  | { readonly mode: "no-network" }
  | { readonly mode: "allowlist"; readonly allowedHosts: readonly string[] };

export interface RegistryLogin {
  readonly host: string;
  readonly username: string;
  readonly password: string;
}

export interface TaskResources {
  readonly cpus?: number;
  readonly memoryMb?: number;
  readonly storageMb?: number;
  readonly gpus?: number;
}

export interface TaskImageSource {
  readonly dockerImage?: string;
  readonly contextDir: string;
  readonly taskName: string;
  readonly registryLogin?: RegistryLogin;
  readonly resources: TaskResources;
  readonly buildTimeoutSec: number;
  readonly workdir?: string;
  readonly defaultUser?: string;
}

export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly user?: string;
  readonly signal?: AbortSignal;
  readonly onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
}

export interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface TaskEnvironment {
  readonly defaultUser?: string;
  readonly workdir?: string;
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  writeFile(remotePath: string, content: Buffer | string): Promise<void>;
  readFile(remotePath: string): Promise<Buffer | undefined>;
  uploadDir(localDir: string, remoteDir: string): Promise<void>;
  downloadDir(remoteDir: string, localDir: string, options?: { maxBytes?: number }): Promise<void>;
  setNetworkPolicy?(policy: NetworkPolicy): Promise<void>;
  close(): Promise<void>;
}

export interface StartTaskEnvOptions {
  /** Outer deadline budget, including sandbox creation, setup and output collection. */
  readonly timeoutMs?: number;
  readonly source: TaskImageSource;
  readonly network: NetworkPolicy;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly onLog?: (line: string) => void;
}

export interface PrepareImageResult {
  readonly status: "built" | "exists" | "skipped" | "failed";
  readonly detail?: string;
}

export interface TaskEnvironmentDriver {
  /**
   * Whether `setNetworkPolicy` enforces every policy on a running sandbox, and throws when it
   * can't. Only then may a sandbox start with more network than its agent gets.
   */
  readonly restrictsRunning?: true;
  start(options: StartTaskEnvOptions): Promise<TaskEnvironment>;
  prepareImage?(
    source: TaskImageSource,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ): Promise<PrepareImageResult>;
}

export type TaskEnvFactory = (environment: HarborEnvironment) => TaskEnvironmentDriver;

/** Registry credentials from the run environment, matching `dockerImage` (or any compose image). */
export function registryLoginFromEnv(
  env: NodeJS.ProcessEnv,
  dockerImage?: string,
): RegistryLogin | undefined {
  const host = env.SELFBENCH_REGISTRY_HOST?.trim();
  const username = env.SELFBENCH_REGISTRY_USERNAME?.trim();
  const password = env.SELFBENCH_REGISTRY_PASSWORD;
  if (!host || !username || !password) return undefined;
  if (dockerImage && !dockerImage.startsWith(`${host}/`)) return undefined;
  return { host, username, password };
}

/** Deterministic content hash for a prebuilt image tag/digest. */
export function prebuiltImageHash(image: string, length = 8): string {
  return createHash("sha256").update(image).digest("hex").slice(0, length);
}

/** Parses OCI config `Env` entries (`["KEY=VAL", ...]`) into a record. */
export function imageEnv(config: { readonly Env?: readonly string[] }): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const item of config.Env ?? []) {
    const eq = item.indexOf("=");
    if (eq <= 0) continue;
    entries[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return entries;
}

const VALID_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Exports OCI image environment variables in `/etc/profile.d` without clobbering existing values. */
export function profileScript(env: Readonly<Record<string, string>>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(env).sort(([a], [b]) => a.localeCompare(b))) {
    if (!VALID_ENV_KEY.test(key)) continue;
    const quoted = shellQuote(value);
    if (key === "PATH") {
      lines.push(`export PATH=${quoted}\${PATH:+:$PATH}`);
    } else {
      lines.push(
        `export ${key}="\${${key}-${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "\\$").replaceAll("`", "\\`")}}"`,
      );
    }
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export function formatMib(mib: number): string {
  return mib % 1024 === 0 ? `${mib / 1024} GiB` : `${mib} MiB`;
}

/** Wraps a bash command with optional working directory and environment exports. */
export function wrapBashCommand(
  command: string,
  options?: { cwd?: string | undefined; env?: Readonly<Record<string, string>> | undefined },
): string {
  const prefix: string[] = [];
  if (options?.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (VALID_ENV_KEY.test(key)) prefix.push(`export ${key}=${shellQuote(value)}`);
    }
  }
  if (options?.cwd) prefix.push(`cd ${shellQuote(options.cwd)}`);
  return prefix.length > 0 ? `${prefix.join("; ")}; ${command}` : command;
}
