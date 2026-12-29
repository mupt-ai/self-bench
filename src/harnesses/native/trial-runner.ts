import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { HarborEnvironment } from "../../contracts/config/providers.js";
import type { TrialAction, TrialActivity } from "../../contracts/trial-activity.js";
import { SandboxCapacityError } from "../../sandbox/contracts.js";
import {
  defaultTaskEnvFactory,
  type NetworkPolicy,
  type TaskEnvFactory,
  type TaskEnvironment,
} from "../../sandbox/task-env/index.js";
import { rollingLog } from "../../sandbox/task-env/output.js";
import { parseAgentArgs } from "./agent-setup.js";
import { saveAgentWork } from "./agent-work.js";
import { SmokeCheckFailed } from "./agents/contract-gates.js";
import {
  AgentTimeoutError,
  dispatchAgent,
  formatTrialException,
  type NativeTrialOutcome,
  PiSetupError,
} from "./regrade-prepare.js";
import { resolveSetupNetwork } from "./setup-network.js";
import {
  isReviewTask,
  loadTask,
  resolveAgentNetwork,
  resolveVerifierNetwork,
} from "./task-config.js";
import { type AgentMetrics, finalizeAgentLogs } from "./trajectories.js";
import { saveTrialResult } from "./trial-result.js";
import { type JudgeWindow, runVerifier, VerifierTimeoutError } from "./verifier.js";

export {
  AgentTimeoutError,
  type NativeTrialOutcome,
  prepareNativeImages,
  runNativeRegrade,
} from "./regrade-prepare.js";

export interface NativeTrialOptions {
  readonly taskPath: string;
  readonly jobsPath: string;
  readonly jobName: string;
  readonly trialName?: string;
  readonly environment: HarborEnvironment;
  readonly agent: string;
  readonly model?: string;
  readonly agentArguments?: readonly string[];
  readonly conditionArguments?: readonly string[];
  readonly extraAllowedHosts?: readonly string[];
  readonly verifierEnv?: readonly string[];
  readonly disableVerification?: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onActivity?: (event: TrialActivity["phase"] | TrialAction) => void;
  readonly onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  readonly taskEnvFactory?: TaskEnvFactory;
  readonly judgeWindow?: JudgeWindow;
}

/** Runs one native trial and writes Harbor-compatible results, logs and artifacts. */
export async function runNativeTrial(options: NativeTrialOptions): Promise<NativeTrialOutcome> {
  const driver = (options.taskEnvFactory ?? defaultTaskEnvFactory)(options.environment);
  const parsedArgs = parseAgentArgs([
    ...(options.conditionArguments ?? []),
    ...(options.agentArguments ?? []),
  ]);
  const task = await loadTask(options.taskPath, parsedArgs.extraInstructions);
  const safeTaskName =
    task.name.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "task";
  const trialName = options.trialName ?? `${safeTaskName}__${crypto.randomUUID().slice(0, 8)}`;
  const jobDir = join(options.jobsPath, options.jobName);
  const trialDir = join(jobDir, trialName);
  const agentDir = join(trialDir, "agent");
  const artifactsDir = join(trialDir, "artifacts");
  const verifierDir = join(trialDir, "verifier");
  await Promise.all([
    mkdir(agentDir, { recursive: true }),
    mkdir(artifactsDir, { recursive: true }),
    mkdir(verifierDir, { recursive: true }),
  ]);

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

  let agentEnv: TaskEnvironment | undefined;
  let verifierEnv: TaskEnvironment | undefined;
  let agentTiming: { started_at: string; finished_at: string } | undefined;
  let verifierTiming: { started_at: string; finished_at: string } | undefined;
  let agentMetadata: Readonly<Record<string, unknown>> | undefined;
  let agentMetrics: AgentMetrics = {};
  let verifierRewards: Record<string, number> | undefined;
  let exceptionInfo: { exception_type: string; exception_message: string } | undefined;

  const agentNetwork = resolveAgentNetwork(task.config, options.extraAllowedHosts);
  const verifierNetwork = resolveVerifierNetwork(task.config);
  const setupNetwork = driver.restrictsRunning
    ? resolveSetupNetwork(task.config, options.agent, agentNetwork)
    : agentNetwork;
  let network = setupNetwork;
  const setNetwork = async (policy: NetworkPolicy) => {
    if (!isDeepStrictEqual(network, policy)) {
      if (!agentEnv?.setNetworkPolicy) throw new Error("The sandbox cannot change its network");
      await agentEnv.setNetworkPolicy(policy);
    }
    network = policy;
  };
  const restrictNetwork = () => setNetwork(agentNetwork);

  try {
    if (isReviewTask(task.config) && !["terminus-2", "nop"].includes(options.agent))
      throw new Error("Use Terminus 2 for code review tasks: the solver sandbox has no network.");
    const common = {
      env: options.env,
      onLog: log,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    const start = (signal?: AbortSignal) => {
      network = setupNetwork;
      return driver.start({
        ...common,
        source: task.agentSource,
        network: setupNetwork,
        ...(signal ? { signal } : {}),
      });
    };
    agentEnv = await start(options.signal);
    let collectionError: string | undefined;
    const agentStart = new Date().toISOString();
    const agentTimeoutMs = Math.max(1000, task.agentTimeoutSec * 1000);
    const agentTimeoutSignal = AbortSignal.timeout(agentTimeoutMs);
    const agentSignal = options.signal
      ? AbortSignal.any([options.signal, agentTimeoutSignal])
      : agentTimeoutSignal;

    try {
      options.onActivity?.("solving");
      agentMetadata = await dispatchAgent(
        options.agent,
        {
          env: agentEnv,
          instruction: task.instruction,
          ...(options.model ? { model: options.model } : {}),
          kwargs: parsedArgs.kwargs,
          skills: parsedArgs.skills,
          processEnv: options.env,
          ...(task.agentUser ? { agentUser: task.agentUser } : {}),
          timeoutMs: agentTimeoutMs,
          signal: agentSignal,
          restrictNetwork,
          onOutput,
          ...(options.environment === "e2b" && options.onActivity
            ? { onAction: options.onActivity }
            : {}),
          onLog: log,
        },
        task,
        options.environment === "e2b"
          ? async () => {
              await agentEnv?.close();
              agentSignal.throwIfAborted();
              agentEnv = await start(agentSignal);
              return agentEnv;
            }
          : undefined,
      );
      if (network !== agentNetwork)
        throw new Error(`${options.agent} ran before its network was limited`);
    } catch (error) {
      if (error instanceof PiSetupError) {
        exceptionInfo = formatTrialException(error);
        throw error;
      }
      if (error instanceof SmokeCheckFailed) {
        agentMetadata = error.metadata;
        exceptionInfo = {
          exception_type: "SmokeCheckFailed",
          exception_message: error.message,
        };
        throw error;
      }
      if (
        error instanceof AgentTimeoutError ||
        (agentTimeoutSignal.aborted && !options.signal?.aborted)
      ) {
        exceptionInfo = {
          exception_type: "AgentTimeoutError",
          exception_message:
            error instanceof AgentTimeoutError
              ? error.message
              : `Agent timed out after ${task.agentTimeoutSec} seconds`,
        };
      } else {
        throw error;
      }
    } finally {
      agentTiming = { started_at: agentStart, finished_at: new Date().toISOString() };
      // A failed install leaves the network open: limit it before running the task's commands.
      await restrictNetwork().catch(() => undefined);
      if (exceptionInfo?.exception_type !== "PiSetupError")
        collectionError = await saveAgentWork(agentEnv, task.artifactPaths, {
          onLog: log,
          collect: network === agentNetwork ? task.verifierCollect : [],
          agentDir,
          artifactsDir,
          ...(options.signal ? { signal: options.signal } : {}),
        });
    }
    if (collectionError) {
      exceptionInfo = undefined; // Even at the agent's time limit, there is nothing to score.
      throw new Error(collectionError);
    }

    agentMetrics = await finalizeAgentLogs(options.agent, agentDir, options.model).catch(
      () => ({}),
    );

    if (!options.disableVerification) {
      options.onActivity?.("grading");
      const verifierStart = new Date().toISOString();
      try {
        if (task.verifierMode === "separate" && task.verifierSource) {
          await agentEnv.close();
          agentEnv = undefined;
          verifierEnv = await driver.start({
            ...common,
            source: task.verifierSource,
            network: verifierNetwork,
            ...(options.signal ? { signal: options.signal } : {}),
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
        } else {
          if (agentEnv.setNetworkPolicy) await setNetwork(verifierNetwork);
          verifierRewards = await runVerifier({
            env: agentEnv,
            task,
            verifierDir,
            ...(options.verifierEnv ? { verifierEnvEntries: options.verifierEnv } : {}),
            skipTestsUpload: false,
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.judgeWindow ? { judgeWindow: options.judgeWindow } : {}),
            onOutput,
          });
        }
      } catch (error) {
        if (error instanceof VerifierTimeoutError) {
          exceptionInfo = {
            exception_type: "VerifierTimeoutError",
            exception_message: error.message,
          };
        } else {
          throw error;
        }
      } finally {
        verifierTiming = { started_at: verifierStart, finished_at: new Date().toISOString() };
      }
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    const gate = options.agent === "smoke" || options.agent === "oracle";
    if (error instanceof SandboxCapacityError && (!agentTiming || gate)) throw error;
    exceptionInfo ??= formatTrialException(error);
  } finally {
    await agentEnv?.close().catch(() => undefined);
    await verifierEnv?.close().catch(() => undefined);
  }

  return saveTrialResult(options.jobName, trialDir, jobDir, logLines.text(), {
    trial_name: trialName,
    task_name: task.name,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    ...(agentTiming ? { agent_execution: agentTiming } : {}),
    ...(verifierTiming ? { verifier: verifierTiming } : {}),
    agent_result: { ...agentMetrics, ...(agentMetadata ? { metadata: agentMetadata } : {}) },
    verifier_result: verifierRewards ? { rewards: verifierRewards } : null,
    exception_info: exceptionInfo ?? null,
  });
}
