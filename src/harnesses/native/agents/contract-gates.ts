import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type AgentContract,
  agentContractInputSchema,
  canonicalAgentContractJson,
} from "../../../contracts/agent-contract.js";
import { execChecked, retryInstall } from "../agent-setup.js";
import type { AgentRunContext } from "./pi-muse.js";

const REMOTE_INSTRUCTION = "/tmp/selfbench-instruction.md";
const REMOTE_AGENT_LOG = "/logs/agent/agent.txt";
const MAX_ENV_INSTRUCTION_BYTES = 32_768;
const SMOKE_OUTPUT_LIMIT = 200_000;
const SMOKE_CMD = "bash /opt/selfbench-environment/smoke.sh 2>&1";
const SMOKE_RESTORE = "git -C /app reset -q --hard && git -C /app clean -fdq";
const SMOKE_INIT_BASE =
  "chmod 755 /opt/selfbench-environment/smoke.sh /opt/selfbench-environment/services.sh" +
  " && git -C /app add -A" +
  " && git -C /app -c core.hooksPath=/dev/null commit -qm selfbench-setup --allow-empty --no-verify" +
  " && mkdir -p /opt/selfbench" +
  " && cp -a /app/.git /opt/selfbench/base.git";

/** Thrown when a task's smoke check exits non-zero; ends the trial before verification. */
export class SmokeCheckFailed extends Error {
  readonly metadata: Readonly<Record<string, unknown>>;
  constructor(message: string, metadata: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "SmokeCheckFailed";
    this.metadata = metadata;
  }
}

/** Loads and digest-verifies a staged BYO `AgentContract` JSON file. */
export async function loadVerifiedContract(contractPath: string): Promise<AgentContract> {
  const parsed = agentContractInputSchema.parse(JSON.parse(await readFile(contractPath, "utf8")));
  const { digest: supplied, ...body } = parsed;
  const expected = `sha256:${createHash("sha256").update(canonicalAgentContractJson(body)).digest("hex")}`;
  if (!supplied || supplied !== expected) {
    throw new Error(`agent contract digest mismatch: expected ${expected}, got ${supplied}`);
  }
  return { ...body, digest: expected };
}

/**
 * Executes a declarative BYO `AgentContract` inside the task environment.
 */
export async function runContractAgent(
  ctx: AgentRunContext,
  options: { readonly installBackoffMs?: number } = {},
): Promise<Record<string, unknown>> {
  const contractPath =
    typeof ctx.kwargs.contract_path === "string" ? ctx.kwargs.contract_path : undefined;
  if (!contractPath) throw new Error("ContractAgent requires contract_path");
  const contract = await loadVerifiedContract(contractPath);

  const baseEnv: Record<string, string> = { ...(contract.env ?? {}) };
  for (const secretName of contract.secrets ?? []) {
    const val = ctx.processEnv[secretName];
    if (!val) throw new Error(`Required contract secret ${secretName} is not set`);
    baseEnv[secretName] = val;
  }

  if (contract.install_cmd) {
    await retryInstall(
      async () => {
        await execChecked(ctx.env, `set -euo pipefail; ${contract.install_cmd}`, {
          env: baseEnv,
          ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          label: `install ${contract.name}`,
        });
      },
      {
        ...(options.installBackoffMs !== undefined ? { backoffMs: options.installBackoffMs } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(ctx.onLog ? { onLog: ctx.onLog } : {}),
      },
    );
  }

  const model = ctx.model ?? "";
  const runEnv: Record<string, string> = {
    ...baseEnv,
    MODEL: model,
    SELFBENCH_MODEL: model,
    INSTRUCTION_FILE: REMOTE_INSTRUCTION,
    SELFBENCH_LOGS_DIR: "/logs/agent",
  };
  if (Buffer.byteLength(ctx.instruction, "utf8") <= MAX_ENV_INSTRUCTION_BYTES) {
    runEnv.SELFBENCH_INSTRUCTION = ctx.instruction;
  }
  const thinking = ctx.processEnv.SELFBENCH_THINKING;
  if (thinking) {
    runEnv.SELFBENCH_THINKING = thinking;
    if (contract.thinking_env) runEnv[contract.thinking_env] = thinking;
  }
  const protocolKeys =
    contract.protocol === "anthropic-messages"
      ? ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]
      : ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_BASE"];
  for (const key of protocolKeys) {
    const val = ctx.processEnv[key];
    if (val) runEnv[key] = val;
  }

  await ctx.env.writeFile(REMOTE_INSTRUCTION, ctx.instruction);
  const runCmd = [
    "set -o pipefail;",
    "mkdir -p /logs/agent;",
    `(${contract.run_cmd}) 2>&1 </dev/null | tee ${REMOTE_AGENT_LOG}`,
  ].join(" ");
  await execChecked(ctx.env, runCmd, {
    env: runEnv,
    timeoutMs: ctx.timeoutMs,
    ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.onOutput ? { onOutput: ctx.onOutput } : {}),
    label: contract.name,
  });
  return {
    contract_name: contract.name,
    contract_digest: contract.digest,
    exit_code: 0,
  };
}

/**
 * Runs a task's `/opt/selfbench-environment/smoke.sh` inside the agent phase and restores `/app`.
 */
export async function runSmokeAgent(ctx: AgentRunContext): Promise<Record<string, unknown>> {
  const smokeDir = ctx.processEnv.SELFBENCH_SMOKE_DIR;
  if (smokeDir) {
    await execChecked(ctx.env, "mkdir -p /opt/selfbench-environment /opt/selfbench", {
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      label: "prepare smoke directory",
    });
    for (const name of ["smoke.sh", "services.sh"]) {
      const source = join(smokeDir, name);
      if (
        await access(source).then(
          () => true,
          () => false,
        )
      ) {
        await ctx.env.writeFile(`/opt/selfbench-environment/${name}`, await readFile(source));
      }
    }
    await execChecked(ctx.env, SMOKE_INIT_BASE, {
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      label: "initialize agent baseline",
    });
  }

  const result = await ctx.env.exec(SMOKE_CMD, {
    cwd: "/app",
    timeoutMs: ctx.timeoutMs,
    ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.onOutput ? { onOutput: ctx.onOutput } : {}),
  });
  const output = (result.stdout || result.stderr || "").slice(-SMOKE_OUTPUT_LIMIT);
  const metadata = { smoke_exit_code: result.exitCode, smoke_output: output };
  if (result.exitCode !== 0) {
    throw new SmokeCheckFailed(`smoke command exited ${result.exitCode}`, metadata);
  }
  await execChecked(ctx.env, SMOKE_RESTORE, {
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    label: "restore /app after smoke",
  });
  return metadata;
}

/** Runs the reference `solution/solve.sh` inside the task environment (Harbor oracle gate). */
export async function runOracleAgent(
  ctx: AgentRunContext,
  taskDirectory: string,
  workdir?: string,
): Promise<void> {
  const solutionDir = join(taskDirectory, "solution");
  await ctx.env.uploadDir(solutionDir, "/solution");
  await execChecked(
    ctx.env,
    "set -euo pipefail; mkdir -p /logs/agent; chmod +x /solution/solve.sh; bash /solution/solve.sh 2>&1 | tee /logs/agent/oracle.txt",
    {
      cwd: workdir ?? "/app",
      timeoutMs: ctx.timeoutMs,
      ...(ctx.agentUser ? { user: ctx.agentUser } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(ctx.onOutput ? { onOutput: ctx.onOutput } : {}),
      label: "oracle",
    },
  );
}

/** No-op agent used for baseline checks. */
export async function runNopAgent(): Promise<void> {}
