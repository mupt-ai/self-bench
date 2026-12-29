import { cp, mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HarborEnvironment } from "../../contracts/config/providers.js";
import { SandboxCapacityError } from "../../sandbox/contracts.js";
import {
  defaultTaskEnvFactory,
  type TaskEnvFactory,
  type TaskEnvironment,
} from "../sandboxes/index.js";
import { rollingLog } from "../sandboxes/output.js";
import { loadTask, resolveVerifierNetwork } from "../tasks/task-config.js";
import { formatTrialException } from "./trial-exception.js";
import { type JudgeWindow, runVerifier } from "./verifier.js";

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
