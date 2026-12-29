import { failureMessage, isTransportFailure } from "../../lib/transport.js";
import type { TaskEnvironment } from "../sandboxes/index.js";
import type { ParsedTask } from "../tasks/task-config.js";
import { CommandExitError, execChecked } from "./agent-setup.js";
import { runClaudeCodeAgent } from "./claude-code.js";
import { runCodexAgent } from "./codex.js";
import { runContractAgent, runNopAgent, runOracleAgent, runSmokeAgent } from "./contract-gates.js";
import { runMiniSweAgent, runTerminus2Agent } from "./miniswe-terminus.js";
import { preparePi } from "./pi-bootstrap.js";
import { type AgentRunContext, preparePiCommand, runMuseCodeAgent } from "./pi-muse.js";

export class AgentTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentTimeoutError";
  }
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
