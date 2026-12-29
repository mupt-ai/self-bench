import { access, cp, mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HarborEnvironment } from "../../contracts/config/providers.js";
import { failureMessage, isTransportFailure } from "../../lib/transport.js";
import { SandboxCapacityError } from "../../sandbox/contracts.js";
import {
  defaultTaskEnvFactory,
  type TaskEnvFactory,
  type TaskEnvironment,
  type TaskImageSource,
} from "../../sandbox/task-env/index.js";
import { rollingLog } from "../../sandbox/task-env/output.js";
import { CommandExitError, execChecked } from "./agent-setup.js";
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
import { type AgentRunContext, preparePiCommand, runMuseCodeAgent } from "./agents/pi-muse.js";
import { loadTask, type ParsedTask, resolveVerifierNetwork } from "./task-config.js";
import { type JudgeWindow, runVerifier, VerifierTimeoutError } from "./verifier.js";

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
  readonly timeoutMs?: number;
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
  const logLines = rollingLog();
  const log = (line: string) => {
    logLines.add(line);
    options.onOutput?.("stdout", `${line}\n`);
  };
  const onOutput = (stream: "stdout" | "stderr", chunk: string) => {
    logLines.add(chunk);
    options.onOutput?.(stream, chunk);
  };

  let verifierEnv: TaskEnvironment | undefined;
  let verifierRewards: Record<string, number> | undefined;
  let exceptionInfo: { exception_type: string; exception_message: string } | undefined;
  try {
    verifierEnv = await driver.start({
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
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
    if (!verifierEnv && error instanceof SandboxCapacityError) throw error;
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
  await writeFile(join(trialDir, "trial.log"), logLines.text());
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

export class PiSetupError extends Error {
  override name = "PiSetupError";
}

async function prepareLogs(ctx: AgentRunContext) {
  // As in Harbor, any user may write logs: a task may run its agent as one that can't create /logs.
  await execChecked(
    ctx.env,
    "mkdir -p /logs/agent /logs/artifacts && chmod 777 /logs/agent /logs/artifacts",
    { user: "root", ...(ctx.signal ? { signal: ctx.signal } : {}), label: "prepare log folders" },
  );
}

function isSandboxTransportFailure(error: unknown): boolean {
  return !(error instanceof CommandExitError) && isTransportFailure(error);
}

// Retry only preparation, never the command: a dropped response to --print may already have cost money.
async function stagePi(
  ctx: AgentRunContext,
  dariCapture: boolean,
  replace?: () => Promise<TaskEnvironment>,
): Promise<() => Promise<void>> {
  // A dead E2B connection needs a new sandbox, not another npm install on the same one;
  // transient npm/curl errors inside a healthy sandbox (CommandExitError) retry locally.
  const retryInstall = replace ? (error: unknown) => !isSandboxTransportFailure(error) : undefined;
  let step = "preparing log folders";
  const prepare = async (attempt: AgentRunContext) => {
    attempt.signal?.throwIfAborted();
    step = "preparing log folders";
    await prepareLogs(attempt);
    step = "installing the runtime";
    const entry = await preparePi(attempt, retryInstall);
    step = "configuring the agent";
    const launch = await preparePiCommand(attempt, entry, { dariCapture });
    attempt.signal?.throwIfAborted();
    return launch;
  };
  try {
    return await prepare(ctx).catch(async (error) => {
      if (!replace || ctx.signal?.aborted || !isSandboxTransportFailure(error)) throw error;
      ctx.onLog?.(
        `Pi setup failed while ${step} (${String(error)}); retrying once in a fresh sandbox`,
      );
      step = "replacing the sandbox";
      return prepare({ ...ctx, env: await replace() });
    });
  } catch (error) {
    const message = error instanceof Error ? failureMessage(error) : String(error);
    throw new PiSetupError(`Pi setup failed while ${step}: ${message}`);
  }
}

export async function dispatchAgent(
  agent: string,
  ctx: AgentRunContext,
  task: ParsedTask,
  replace?: () => Promise<TaskEnvironment>,
): Promise<Record<string, unknown> | undefined> {
  if (["pi", "harbor_gateway:GatewayPi", "harbor_agents:DariPi"].includes(agent)) {
    const launch = await stagePi(ctx, agent === "harbor_agents:DariPi", replace);
    await launch();
    return undefined;
  }
  await prepareLogs(ctx);
  switch (agent) {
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
  const message = error instanceof Error ? failureMessage(error) : String(error);
  return { exception_type: name, exception_message: message };
}
