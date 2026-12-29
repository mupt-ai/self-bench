import { lstat } from "node:fs/promises";
import { basename } from "node:path";
import { raceAbort, shellQuote, sleep } from "../../lib/util.js";
import type { ExecOptions, ExecResult, TaskEnvironment } from "../../sandbox/task-env/types.js";
import type { AgentRunContext } from "./agents/pi-muse.js";

const INSTALL_ATTEMPTS = 3;
const INSTALL_BACKOFF_MS = 15_000;

/**
 * Retries transient agent installation failures (e.g., npm/GitHub/curl blips),
 * matching `RetriesInstall` from the former Harbor bridge.
 */
async function retryInstall(
  work: () => Promise<void>,
  options: {
    retryIf?: (error: unknown) => boolean;
    signal?: AbortSignal;
    backoffMs?: number;
    onLog?: (line: string) => void;
  } = {},
): Promise<void> {
  const backoff = options.backoffMs ?? INSTALL_BACKOFF_MS;
  for (let attempt = 1; attempt <= INSTALL_ATTEMPTS; attempt += 1) {
    try {
      await work();
      return;
    } catch (error) {
      if (
        attempt === INSTALL_ATTEMPTS ||
        options.signal?.aborted ||
        options.retryIf?.(error) === false
      )
        throw error;
      const delay = backoff * attempt;
      options.onLog?.(
        `Agent install attempt ${attempt} failed (${error instanceof Error ? error.message : String(error)}); retrying in ${Math.round(delay / 1000)}s`,
      );
      await (options.signal ? raceAbort(sleep(delay), options.signal) : sleep(delay));
    }
  }
}

const RESTRICT_BACKOFF_MS = 500;

/**
 * Installs an agent, then limits the sandbox to the agent's own network. Every agent that
 * downloads anything inside the sandbox installs through here, before it runs.
 */
export async function installAgent(
  ctx: Pick<AgentRunContext, "signal" | "onLog" | "restrictNetwork">,
  install: () => Promise<void>,
  options: { backoffMs?: number; retryIf?: (error: unknown) => boolean } = {},
): Promise<void> {
  const shared = {
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.onLog ? { onLog: ctx.onLog } : {}),
    ...(options.retryIf ? { retryIf: options.retryIf } : {}),
  };
  await retryInstall(install, { ...options, ...shared });
  if (ctx.restrictNetwork)
    await retryInstall(ctx.restrictNetwork, { backoffMs: RESTRICT_BACKOFF_MS, ...shared });
}

/** Thrown when a command ran inside a healthy sandbox and exited non-zero. */
export class CommandExitError extends Error {}

/**
 * Runs an agent command and throws when exitCode !== 0 (unless `allowFailure` is set). As in
 * Harbor, a pipeline fails with its agent: piped into `tee`, a failed agent would otherwise exit 0
 * and be graded.
 */
export async function execChecked(
  env: TaskEnvironment,
  command: string,
  options: ExecOptions & { allowFailure?: boolean; label?: string } = {},
): Promise<ExecResult> {
  const result = await env.exec(`set -o pipefail; ${command}`, options);
  if (!options.allowFailure && result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(-2000);
    throw new CommandExitError(
      `${options.label ?? "Command"} exited ${result.exitCode}${detail ? `: ${detail}` : ""}`,
    );
  }
  return result;
}

/**
 * Installs missing base CLI utilities (`curl`, `bash`, `ca-certificates`, `git`, `ripgrep`, etc.)
 * without installing Debian's ancient system `nodejs`/`npm` (matching `SkipsSystemNode`).
 */
export async function ensureSystemDeps(
  env: TaskEnvironment,
  packages: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  const filtered = packages.filter((pkg) => pkg !== "nodejs" && pkg !== "npm");
  if (filtered.length === 0) return;
  const checks = filtered.map((pkg) => {
    const bin =
      { ripgrep: "rg", "ca-certificates": "update-ca-certificates", procps: "pkill" }[pkg] ?? pkg;
    return { pkg, command: `command -v ${bin} >/dev/null 2>&1` };
  });
  const checkCmd = checks.map((check) => check.command).join(" && ");
  const present = await env.exec(checkCmd, { user: "root", ...(signal ? { signal } : {}) });
  if (present.exitCode === 0) return;
  // Naming a package that is already there would upgrade it, and an image on an old distribution
  // may no longer be able to download that upgrade.
  const missing = checks.map((check) => `${check.command} || missing="$missing ${check.pkg}";`);
  const pkgList = "$missing";
  await execChecked(
    env,
    [
      "missing='';",
      ...missing,
      "if command -v apt-get >/dev/null 2>&1; then",
      `  DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${pkgList} && rm -rf /var/lib/apt/lists/*;`,
      "elif command -v apk >/dev/null 2>&1; then",
      `  apk add --no-cache ${pkgList};`,
      "elif command -v dnf >/dev/null 2>&1; then",
      `  dnf install -y ${pkgList};`,
      "fi",
    ].join(" "),
    { user: "root", label: "ensureSystemDeps", ...(signal ? { signal } : {}) },
  );
}

/** Shell snippet installing Node 22 via nvm (or Alpine npm) so agents never rely on system Node. */
export function nvmNodeInstallSnippet(): string {
  return [
    "if ldd --version 2>&1 | grep -qi musl || [ -f /etc/alpine-release ]; then",
    "  if ! command -v npm >/dev/null 2>&1; then apk add --no-cache nodejs npm; fi;",
    "else",
    '  export NVM_DIR="$HOME/.nvm";',
    '  if [ ! -s "$NVM_DIR/nvm.sh" ]; then',
    "    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh | bash;",
    "  fi;",
    '  . "$NVM_DIR/nvm.sh";',
    "  nvm install 22 && nvm alias default 22;",
    "fi",
  ].join(" ");
}

/**
 * Installs an npm package globally. `--no-offline` overrides a task image that puts npm in offline
 * mode for its tests, which would fail this install.
 */
export function npmGlobalInstall(spec: string): string {
  return `npm install -g --no-offline ${shellQuote(spec)}`;
}

/** Uploads local skill paths into `targetDir` inside the sandbox. */
export async function uploadSkills(
  env: TaskEnvironment,
  skills: readonly string[],
  targetDir: string,
): Promise<boolean> {
  if (skills.length === 0) return false;
  await execChecked(env, `mkdir -p ${shellQuote(targetDir)}`, { label: "mkdir skills" });
  for (const skillPath of skills) {
    const stats = await lstat(skillPath).catch(() => undefined);
    if (!stats) continue;
    if (stats.isDirectory()) {
      await env.uploadDir(skillPath, `${targetDir}/${basename(skillPath)}`);
    } else if (stats.isFile()) {
      const { readFile } = await import("node:fs/promises");
      await env.writeFile(`${targetDir}/${basename(skillPath)}`, await readFile(skillPath));
    }
  }
  return true;
}

export interface ParsedAgentArgs {
  readonly kwargs: Readonly<Record<string, unknown>>;
  readonly skills: readonly string[];
  readonly extraInstructions: readonly string[];
}

/** Parses `--agent-kwarg key=value`, `--skill <path>`, and `--extra-instruction <text>` args. */
export function parseAgentArgs(args: readonly string[]): ParsedAgentArgs {
  const kwargs: Record<string, unknown> = {};
  const skills: string[] = [];
  const extraInstructions: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const next = args[i + 1];
    if (flag === "--agent-kwarg" && next !== undefined) {
      i += 1;
      const eq = next.indexOf("=");
      if (eq > 0) {
        const key = next.slice(0, eq);
        const raw = next.slice(eq + 1);
        kwargs[key] = parseKwargValue(raw);
      }
    } else if (flag === "--skill" && next !== undefined) {
      i += 1;
      skills.push(next);
    } else if (flag === "--extra-instruction" && next !== undefined) {
      i += 1;
      extraInstructions.push(next);
    }
  }
  return { kwargs, skills, extraInstructions };
}

function parseKwargValue(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  if (
    (raw.startsWith("{") && raw.endsWith("}")) ||
    (raw.startsWith("[") && raw.endsWith("]")) ||
    (raw.startsWith('"') && raw.endsWith('"'))
  ) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}
