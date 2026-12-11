import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HarborEnvironment } from "../../contracts/config/providers.js";
import { runCommand } from "../../lib/process.js";
import { projectRoot } from "../../lib/project-paths.js";

/** Process policy for generation gates, not provider lifetimes; solver trials use trialTimeouts. */
export const HARBOR_VERSION = "0.25.0";

export const HARBOR_PROCESS_TIMEOUT_MS = {
  gate: 3 * 60 * 60 * 1000,
  // The worker image has no bytecode for Harbor and cannot cache it, so every call imports Harbor
  // from source; ten at once on a new 2-vCPU worker took longer than 15 seconds.
  version: 60 * 1000,
} as const;

export interface HarborRunCommand {
  taskPath: string;
  jobsPath: string;
  jobName: string;
  environment: HarborEnvironment;
  agent: string;
  solver?: { model: string; agentArguments: readonly string[] };
  /** Provider hosts merged into Harbor's agent network allowlist for this trial. */
  extraAllowedHosts?: readonly string[];
  /** Harbor `--ve` entries, `KEY=VALUE`, for the verifier (an LLM judge's key, judgeTrial). */
  verifierEnv?: readonly string[];
  /** A run condition's `--skill` and `--extra-instruction` arguments (conditionArguments). */
  conditionArguments?: readonly string[];
  /** Skip verification in this `harbor run` so grading runs independently from persisted artifacts. */
  disableVerification?: boolean;
  quiet?: boolean;
}

export interface HarborRegradeCommand {
  sourcePath: string;
  taskPath: string;
  trialsDir: string;
  trialName: string;
  environment: HarborEnvironment;
  /** Harbor `--ve` entries, `KEY=VALUE`, for the verifier (an LLM judge's key, judgeTrial). */
  verifierEnv?: readonly string[];
}

/** Arguments remain separate strings: task paths and model names are never shell interpolated. */
export function harborRunArguments(input: HarborRunCommand): string[] {
  return [
    "run",
    "--path",
    input.taskPath,
    "--agent",
    input.agent,
    ...(input.solver ? ["--model", input.solver.model] : []),
    "--env",
    harborEnvironmentArgument(input.environment),
    "--jobs-dir",
    input.jobsPath,
    "--job-name",
    input.jobName,
    "--n-attempts",
    "1",
    "--n-concurrent",
    "1",
    "--max-retries",
    "0",
    "--delete",
    "--yes",
    ...(input.disableVerification ? ["--disable-verification"] : []),
    ...(input.quiet ? ["--quiet"] : []),
    ...(input.extraAllowedHosts ?? []).flatMap((host) => ["--allow-agent-host", host]),
    ...(input.verifierEnv ?? []).flatMap((entry) => ["--ve", entry]),
    ...(input.conditionArguments ?? []),
    ...(input.solver?.agentArguments ?? []),
  ];
}

/** Arguments for `harbor trials regrade`: runs only the separate verifier over persisted outputs. */
export function harborRegradeArguments(input: HarborRegradeCommand): string[] {
  return [
    "trials",
    "regrade",
    input.sourcePath,
    "--task-path",
    input.taskPath,
    "--env",
    harborEnvironmentArgument(input.environment),
    "--trials-dir",
    input.trialsDir,
    "--trial-name",
    input.trialName,
    ...(input.verifierEnv ?? []).flatMap((entry) => ["--ve", entry]),
  ];
}

const SELFBENCH_ENVIRONMENTS: Partial<Record<HarborEnvironment, string>> = {
  modal: "selfbench_environments:SelfBenchModalEnvironment",
  e2b: "selfbench_environments:SelfBenchE2BEnvironment",
  daytona: "selfbench_environments:SelfBenchDaytonaEnvironment",
  vercel: "selfbench_environments:SelfBenchVercelEnvironment",
};

/**
 * Modal runs through SelfBench's subclass of Harbor's Modal environment (runtime/selfbench_modal.py),
 * which pulls a task's images from SelfBench's registry with the run's grant and caps each
 * sandbox's lifetime; otherwise it behaves exactly like `--env modal`. E2B's subclass (runtime/selfbench_e2b.py) rebuilds a
 * template whose last build failed instead of starting from it, and says when a key's E2B plan is
 * too small for Harbor's 24-hour sandboxes. Daytona and Vercel adapters add scoped private-image
 * authentication during startup; Docker uses its per-run DOCKER_CONFIG.
 */
function harborEnvironmentArgument(environment: HarborEnvironment): string {
  return SELFBENCH_ENVIRONMENTS[environment] ?? environment;
}

/** Thrown when the installed Harbor binary does not match HARBOR_VERSION. */
export class HarborVersionError extends Error {
  constructor(actual: string) {
    super(
      `Harbor version ${actual.trim() || "unknown"} does not match supported ${HARBOR_VERSION}`,
    );
    this.name = "HarborVersionError";
  }
}

/** Callers must first resolve their distinct generation/solver credential boundaries. */
export function assertHarborVersion(actual: string): void {
  if (actual.trim() !== HARBOR_VERSION) throw new HarborVersionError(actual);
}

const verifiedHarborBinaries = new Map<string, Promise<void>>();

/** Resolves `work`, or rejects with `signal.reason` if `signal` aborts first. */
function raceSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Checks `harbor --version` once per `(executable path, mtime, size)` in this process, coalescing
 * concurrent cold-start checks and avoiding repeated 15-60s Python imports while still re-checking
 * if the binary on PATH changes. Custom command runners bypass the process cache.
 */
export async function verifyHarborVersion(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  command: typeof runCommand = runCommand,
): Promise<void> {
  signal?.throwIfAborted();
  if (command !== runCommand) {
    const version = await command("harbor", ["--version"], {
      env,
      timeoutMs: HARBOR_PROCESS_TIMEOUT_MS.version,
      ...(signal ? { signal } : {}),
    });
    assertHarborVersion(version.stdout);
    return;
  }
  let fingerprint: string | undefined;
  for (const directory of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(directory, "harbor");
    const info = await stat(candidate).catch(() => undefined);
    if (info?.isFile()) {
      fingerprint = `${candidate}:${info.mtimeMs}:${info.size}`;
      break;
    }
  }
  if (!fingerprint) {
    const version = await runCommand("harbor", ["--version"], {
      env,
      timeoutMs: HARBOR_PROCESS_TIMEOUT_MS.version,
      ...(signal ? { signal } : {}),
    });
    assertHarborVersion(version.stdout);
    return;
  }
  let pending = verifiedHarborBinaries.get(fingerprint);
  if (!pending) {
    pending = runCommand("harbor", ["--version"], {
      env,
      timeoutMs: HARBOR_PROCESS_TIMEOUT_MS.version,
    })
      .then((version) => assertHarborVersion(version.stdout))
      .catch((error) => {
        if (verifiedHarborBinaries.get(fingerprint) === pending)
          verifiedHarborBinaries.delete(fingerprint);
        throw error;
      });
    verifiedHarborBinaries.set(fingerprint, pending);
  }
  await (signal ? raceSignal(pending, signal) : pending);
}

export function harborProcessEnvironment(resolved: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Harbor prints its result tables with rich, which truncates columns to COLUMNS (80 without a
  // terminal); a wide width keeps every metric name and value whole in captured logs. Harbor's
  // job-finished telemetry imports litellm just to split model names, which takes a run's peak
  // from ~105 MiB to ~280 MiB, and it would report our jobs to Harbor's analytics.
  return {
    ...resolved,
    PYTHONPATH: harborPythonPath(),
    COLUMNS: "320",
    HARBOR_TELEMETRY: "off",
  };
}

/**
 * The Python interpreter Harbor itself runs on (the `harbor` executable's shebang), for scripts
 * that drive Harbor's environments directly, such as runtime/selfbench_prepare.py.
 */
export async function harborPython(env: NodeJS.ProcessEnv): Promise<string> {
  for (const directory of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const shebang = await readFile(join(directory, "harbor"), "utf8").then(
      (text) => text.split("\n", 1)[0],
      () => undefined,
    );
    if (shebang === undefined) continue;
    const interpreter = shebang.startsWith("#!") ? shebang.slice(2).trim() : "";
    if (!isAbsolute(interpreter) || /\s/.test(interpreter))
      throw new Error("Harbor's launcher does not name its Python interpreter");
    return interpreter;
  }
  throw new Error("Harbor is not installed on this worker");
}

/**
 * Harbor imports SelfBench's agent adapters (runtime/*.py) from here. They sit beside this module
 * in the sources and the server build; a maintenance program bundles this module into
 * dist/maintenance, so it finds them where the server build put them.
 */
export function harborPythonPath(): string {
  const beside = fileURLToPath(new URL("./runtime/", import.meta.url));
  if (existsSync(beside)) return beside;
  return join(projectRoot(import.meta.url), "dist/harnesses/harbor/runtime/");
}
