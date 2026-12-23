import { access, cp, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join, posix, resolve, sep } from "node:path";
import type { HarborEnvironment } from "../../contracts/config/providers.js";
import {
  defaultTaskEnvFactory,
  type TaskEnvFactory,
  type TaskEnvironment,
  type TaskImageSource,
} from "../../sandbox/task-env/index.js";
import { execChecked } from "./agent-setup.js";
import { runClaudeCodeAgent } from "./agents/claude-code.js";
import { runCodexAgent } from "./agents/codex.js";
import {
  runContractAgent,
  runNopAgent,
  runOracleAgent,
  runSmokeAgent,
} from "./agents/contract-gates.js";
import { runMiniSweAgent, runTerminus2Agent } from "./agents/miniswe-terminus.js";
import { preparePi } from "./agents/pi-bootstrap.js";
import { type AgentRunContext, runMuseCodeAgent, runPiAgent } from "./agents/pi-muse.js";
import { loadTask, type ParsedTask, resolveVerifierNetwork } from "./task-config.js";
import { type JudgeWindow, runVerifier, VerifierTimeoutError } from "./verifier.js";

const AGENT_PATCH = "/opt/selfbench/agent.patch";

export class AgentTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentTimeoutError";
  }
}

export interface NativeTrialOutcome {
  readonly trialDir: string;
  readonly result: Record<string, unknown>;
}

export interface NativeRegradeOptions {
  readonly sourcePath: string;
  readonly taskPath: string;
  readonly trialsDir: string;
  readonly trialName: string;
  readonly environment: HarborEnvironment;
  readonly verifierEnv?: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  readonly taskEnvFactory?: TaskEnvFactory;
  readonly judgeWindow?: JudgeWindow;
}

/** Runs isolated separate-verifier grading over restored solver outputs (replaces `harbor trials regrade`). */
export async function runNativeRegrade(options: NativeRegradeOptions): Promise<NativeTrialOutcome> {
  const factory = options.taskEnvFactory ?? defaultTaskEnvFactory;
  const driver = factory(options.environment);
  const task = await loadTask(options.taskPath);
  if (task.verifierMode !== "separate" || !task.verifierSource) {
    throw new Error(`Task ${task.name} does not use a separate verifier environment`);
  }
  const trialDir = join(options.trialsDir, options.trialName);
  const verifierDir = join(trialDir, "verifier");
  const artifactsDir = join(trialDir, "artifacts");
  await mkdir(verifierDir, { recursive: true });
  const sourceArtifacts = join(options.sourcePath, "artifacts");
  if (await stat(sourceArtifacts).catch(() => undefined)) {
    await cp(sourceArtifacts, artifactsDir, { recursive: true });
  }

  const startedAt = new Date().toISOString();
  const logLines: string[] = [];
  const log = (line: string) => {
    logLines.push(line);
    options.onOutput?.("stdout", `${line}\n`);
  };
  const onOutput = (stream: "stdout" | "stderr", chunk: string) => {
    logLines.push(chunk);
    options.onOutput?.(stream, chunk);
  };

  let verifierEnv: TaskEnvironment | undefined;
  let verifierRewards: Record<string, number> | undefined;
  let exceptionInfo: { exception_type: string; exception_message: string } | undefined;
  try {
    verifierEnv = await driver.start({
      source: task.verifierSource,
      network: resolveVerifierNetwork(task.config),
      env: options.env,
      ...(options.signal ? { signal: options.signal } : {}),
      onLog: log,
    });
    verifierRewards = await runVerifier({
      env: verifierEnv,
      task,
      verifierDir,
      ...(options.verifierEnv ? { verifierEnvEntries: options.verifierEnv } : {}),
      skipTestsUpload: task.verifierTestsBundled,
      artifactsDir,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.judgeWindow ? { judgeWindow: options.judgeWindow } : {}),
      onOutput,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    exceptionInfo = formatTrialException(error);
  } finally {
    await verifierEnv?.close().catch(() => undefined);
  }

  const finishedAt = new Date().toISOString();
  const trialResult: Record<string, unknown> = {
    trial_name: options.trialName,
    task_name: task.name,
    started_at: startedAt,
    finished_at: finishedAt,
    verifier: { started_at: startedAt, finished_at: finishedAt },
    verifier_result: verifierRewards ? { rewards: verifierRewards } : null,
    exception_info: exceptionInfo ?? null,
  };
  await writeFile(join(trialDir, "trial.log"), logLines.join("\n"));
  await writeFile(join(trialDir, "result.json"), JSON.stringify(trialResult, null, 2));
  return { trialDir, result: trialResult };
}

/** Pre-builds a task's agent and separate-verifier images (replaces `selfbench_prepare.py`). */
export async function prepareNativeImages(options: {
  readonly taskPath: string;
  readonly environment: HarborEnvironment;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly taskEnvFactory?: TaskEnvFactory;
}): Promise<string> {
  const factory = options.taskEnvFactory ?? defaultTaskEnvFactory;
  const driver = factory(options.environment);
  if (!driver.prepareImage) return "";
  const task = await loadTask(options.taskPath);
  const targets: Array<{ role: "agent" | "verifier"; source: TaskImageSource }> = [
    { role: "agent", source: task.agentSource },
  ];
  const hasTestsDockerfile = await access(join(options.taskPath, "tests", "Dockerfile")).then(
    () => true,
    () => false,
  );
  if (task.verifierSource && hasTestsDockerfile) {
    targets.push({ role: "verifier", source: task.verifierSource });
  }
  const prepare = driver.prepareImage;
  const lines = await Promise.all(
    targets.map(async ({ role, source }) => {
      const outcome = await prepare(source, options.env, options.signal);
      return outcome.detail
        ? `${role} ${outcome.status} ${outcome.detail}`
        : `${role} ${outcome.status}`;
    }),
  );
  return lines.join("\n");
}

export async function dispatchAgent(
  agent: string,
  ctx: AgentRunContext,
  task: ParsedTask,
): Promise<Record<string, unknown> | undefined> {
  // As in Harbor, any user may write logs: a task may run its agent as one that can't create /logs.
  await execChecked(
    ctx.env,
    "mkdir -p /logs/agent /logs/artifacts && chmod 777 /logs/agent /logs/artifacts",
    { user: "root", ...(ctx.signal ? { signal: ctx.signal } : {}), label: "prepare log folders" },
  );
  switch (agent) {
    case "pi":
    case "harbor_gateway:GatewayPi":
      await runPiAgent(ctx, await preparePi(ctx));
      return undefined;
    case "harbor_agents:DariPi":
      await runPiAgent(ctx, await preparePi(ctx), { dariCapture: true });
      return undefined;
    case "codex":
    case "harbor_gateway:GatewayCodex":
      await runCodexAgent(ctx, task.mcpServers);
      return undefined;
    case "claude-code":
    case "harbor_gateway:SelfBenchClaudeCode":
      await runClaudeCodeAgent(ctx, task.mcpServers);
      return undefined;
    case "muse-code":
    case "harbor_muse:SelfBenchMuseCode":
      await runMuseCodeAgent(ctx);
      return undefined;
    case "mini-swe-agent":
      await runMiniSweAgent(ctx);
      return undefined;
    case "terminus-2":
      await runTerminus2Agent(ctx);
      return undefined;
    case "harbor_agents:ContractAgent":
      return await runContractAgent(ctx);
    case "harbor_smoke:SmokeAgent":
    case "smoke":
      return await runSmokeAgent(ctx);
    case "oracle":
      await runOracleAgent(ctx, task.directory, task.agentSource.workdir);
      return undefined;
    case "nop":
      await runNopAgent();
      return undefined;
    default:
      throw new Error(`Unsupported agent: ${agent}`);
  }
}

function safeArtifactRelPath(remotePath: string): string | undefined {
  const normalized = remotePath.replace(/\\/g, "/");
  if (normalized.includes("\0")) return undefined;
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0 || segments.some((s) => s === "..")) return undefined;
  return segments.join("/");
}

export async function collectArtifacts(
  env: TaskEnvironment,
  artifactPaths: readonly string[],
  localArtifactsDir: string,
): Promise<void> {
  const baseDir = resolve(localArtifactsDir);
  const manifest: Array<{ path: string; host_path: string }> = [];
  for (const remotePath of artifactPaths) {
    if (remotePath === "/logs/artifacts") {
      await env.downloadDir("/logs/artifacts", baseDir).catch(() => undefined);
      continue;
    }
    const rel = safeArtifactRelPath(remotePath);
    if (!rel) continue;
    const localTarget = resolve(baseDir, rel);
    if (!localTarget.startsWith(`${baseDir}${sep}`)) continue;
    const bytes = await env.readFile(remotePath);
    if (bytes !== undefined) {
      await mkdir(join(localTarget, ".."), { recursive: true });
      await writeFile(localTarget, bytes);
      manifest.push({ path: remotePath, host_path: rel });
    } else {
      await env.downloadDir(remotePath, localTarget).catch(() => undefined);
      const children = await readdir(localTarget).catch(() => []);
      if (children.length > 0) manifest.push({ path: remotePath, host_path: posix.normalize(rel) });
    }
  }
  await writeFile(join(baseDir, "manifest.json"), JSON.stringify(manifest, null, 2));
}

/**
 * Saves what the agent left: its logs, and its changes as the task's commands collect them. True
 * when its patch is missing because the sandbox stopped answering, so there is nothing to grade.
 */
export async function saveAgentWork(
  env: TaskEnvironment,
  task: ParsedTask,
  options: {
    readonly collect: ParsedTask["verifierCollect"];
    readonly agentDir: string;
    readonly artifactsDir: string;
    readonly signal?: AbortSignal;
  },
): Promise<boolean> {
  for (const collect of options.collect) {
    await env
      .exec(collect.command, {
        ...(collect.user ? { user: collect.user } : {}),
        timeoutMs: collect.timeoutSec * 1000,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      .catch(() => undefined);
  }
  await env.downloadDir("/logs/agent", options.agentDir).catch(() => undefined);
  await collectArtifacts(env, task.artifactPaths, options.artifactsDir).catch(() => undefined);
  if (!task.artifactPaths.includes(AGENT_PATCH)) return false;
  const patch = await stat(join(options.artifactsDir, AGENT_PATCH)).catch(() => undefined);
  if (patch?.isFile()) return false;
  return await env.exec("true", { timeoutMs: 60_000 }).then(
    (result) => result.exitCode !== 0, // `docker exec` in a stopped container
    () => true,
  );
}

export function formatTrialException(error: unknown): {
  exception_type: string;
  exception_message: string;
} {
  if (error instanceof VerifierTimeoutError) {
    return { exception_type: "VerifierTimeoutError", exception_message: error.message };
  }
  if (error instanceof AgentTimeoutError) {
    return { exception_type: "AgentTimeoutError", exception_message: error.message };
  }
  const name = error instanceof Error && error.name ? error.name : "TrialError";
  const message = error instanceof Error ? error.message : String(error);
  return { exception_type: name, exception_message: message };
}
