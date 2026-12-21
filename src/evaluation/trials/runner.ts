import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationFailure } from "@temporalio/common";
import type { ArtifactStore } from "../../artifacts/index.js";
import { trialTimeouts } from "../../contracts/agent-limit.js";
import type { TrialGuardOutcome } from "../../contracts/evaluation-guard.js";
import { scopeOf } from "../../contracts/evaluation-scope.js";
import type { Vault } from "../../db/vault.js";
import { hasSeparateVerifier, readTaskConfig } from "../../harnesses/harbor/task-safety.js";
import { runNativeTrial } from "../../harnesses/native/trial-runner.js";
import { runCommand } from "../../lib/process.js";
import type { SandboxCallback } from "../../sandbox/contracts.js";
import type { TaskEnvFactory } from "../../sandbox/task-env/types.js";
import { conditionArguments } from "../conditions.js";
import { DARI_BILLING, retainDariBilling } from "../cost/dari/billing.js";
import { isDariRun } from "../cost/dari/cost.js";
import { measureTrial, type TrialGateway } from "../cost/gateway.js";
import { solverTrialOutcome } from "../failure-classifier.js";
import { RepeatSpendError } from "../store.js";
import { failureMaterial, keepFailureMaterial } from "../summaries/failure-material.js";
import type { EvaluationInput, EvaluationRun, EvaluationTrial } from "../types.js";
import { trackTrialActivity } from "./activity.js";
import { agentTimingOf } from "./agent-timing.js";
import { saveTrialArtifacts } from "./artifacts.js";
import { claimTrial, WorkerStoppingError } from "./claim.js";
import {
  agentTimedOut,
  applyVerifierScoring,
  blockedScores,
  collectOutput,
  completeLines,
  environmentSecrets,
  piFailure,
  record,
  redactOutput,
  trialLog,
  wholeTranscripts,
} from "./output.js";
import { setUpTrial } from "./setup.js";
import { persistTrialSolverOutputs } from "./solver-archive.js";
import { transcriptSteps } from "./transcript.js";

export interface RunnerOptions {
  command?: typeof runCommand;
  /** Optional native task-environment factory override (used by tests to inject a fake sandbox). */
  taskEnvFactory?: TaskEnvFactory;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  heartbeat?: () => void;
  pollMs?: number;
  /** The least time between saves of a running trial's live output; scales with trial count. */
  progressMs?: number;
  vault?: Pick<Vault, "credentials" | "batches" | "memberRecords" | "scopeOrg">;
  /** Signs the snapshot links Modal image builds fetch; see unpackTrialTask. */
  snapshotLink?: SandboxCallback;
  gateway?: TrialGateway;
  /** Requeues setup failures before the solver starts when another Temporal attempt follows. */
  retry?: boolean;
  /** Aborts when the worker is being stopped: a trial not yet solving then leaves for another. */
  stopping?: AbortSignal;
}

/**
 * Runs one trial under this attempt's claim (claimTrial), so the solver starts at most once.
 * Separate-verifier tasks solve with `--disable-verification`, persist solver outputs, and return
 * `{ needsGrading: true }` so verification runs in an independent, retryable activity.
 */
export async function executeTrial(
  store: ArtifactStore,
  input: EvaluationInput,
  index: number,
  options: RunnerOptions = {},
): Promise<{ needsGrading: boolean; outcome: TrialGuardOutcome }> {
  // The last attempt runs to the end on a stopping worker, since nothing would take it over.
  const stopping = options.retry ? options.stopping : undefined;
  if (stopping?.aborted) throw new WorkerStoppingError();
  const claim = await claimTrial(store, input, index);
  const { run, trial, save } = claim;
  const root = await mkdtemp(join(tmpdir(), "selfbench-evaluation-"));
  const command = options.command ?? runCommand;
  const environment = options.env ?? process.env;
  const secrets = environmentSecrets(environment);
  const redact = (text: string) => redactOutput(text, secrets);
  // The solver may spend from the moment it starts, so only a failure before then is retried.
  let solving = false;
  let retrying = false;
  let needsGrading = false;
  try {
    const signals = [options.signal, stopping].filter((signal) => signal !== undefined);
    const ready = await setUpTrial(store, input, run, trial, index, root, secrets, {
      ...options,
      ...(signals.length > 0 ? { setupSignal: AbortSignal.any(signals) } : {}),
      command,
      env: environment,
      claimId: claim.claimId,
    });
    const separate = hasSeparateVerifier(await readTaskConfig(ready.taskPath));
    if (stopping?.aborted) throw new WorkerStoppingError();
    await claim.startSolver();
    solving = true;
    const context = { ...ready, ...claim };
    const material = await runTrial({ ...context, store, index, redact, options, separate });
    needsGrading = separate;
    // Kept before the trial is saved completed, so no explanation can start without it.
    if (material !== undefined)
      await keepFailureMaterial(store, { ...scopeOf(input), id: input.id, index }, material);
  } catch (error) {
    // This attempt lost its claim (or its evaluation stopped); the trial's holder records it.
    if (error instanceof RepeatSpendError) {
      options.signal?.throwIfAborted();
      throw error;
    }
    const stopped = !solving && stopping?.aborted === true;
    const failure = stopped
      ? new WorkerStoppingError()
      : new Error(redact(error instanceof Error ? error.message : "Solver failed"));
    // A retry needs the trial back in the queue; if that write fails, the failure is recorded here.
    retrying =
      !solving &&
      options.retry === true &&
      !options.signal?.aborted &&
      // A stop can surface through a step that refuses its own failures (refuseWithoutRetry).
      (stopped || !(error instanceof ApplicationFailure && error.nonRetryable)) &&
      (await claim.requeue().then(
        () => true,
        () => false,
      ));
    if (retrying) throw failure;
    const blocked = solving ? blockedScores(failure.message) : undefined;
    Object.assign(trial, blocked ?? { status: "failed" }, { error: failure.message });
    delete trial.agentTimedOut;
    delete trial.verifierTimedOut;
  } finally {
    try {
      if (!retrying) {
        if (!needsGrading) trial.finishedAt = new Date().toISOString();
        await save();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  options.signal?.throwIfAborted();
  const outcome = solverTrialOutcome(trial, { needsGrading, solverStarted: solving });
  return { needsGrading, outcome };
}

type RunTrialContext = {
  store: ArtifactStore;
  run: EvaluationRun;
  trial: EvaluationTrial;
  index: number;
  save: () => Promise<void>;
  separate: boolean;
  saveActivity: Awaited<ReturnType<typeof claimTrial>>["saveActivity"];
  redact: (text: string) => string;
  options: RunnerOptions;
} & Awaited<ReturnType<typeof setUpTrial>>;

async function runTrial(context: RunTrialContext): Promise<string | undefined> {
  const { store, run, trial, index, save, taskPath, jobs, model, child, redact, options } = context;
  let stdout = "";
  let outputs = new Map<string, string>();
  let polling = Promise.resolve();
  let refreshing = false;
  let lastSnapshot = "";
  let lastSave = 0;
  const interval = options.progressMs ?? Math.max(10_000, run.trials.length * 1_000);
  const activity = trackTrialActivity(context.saveActivity, interval);
  const refresh = async (archive: boolean) => {
    const files = await collectOutput(jobs);
    const clean = new Map(
      [...files].map(([name, text]) => [
        name,
        redact(!archive && !name.endsWith(".json") ? completeLines(text) : text),
      ]),
    );
    // Live, the collected tail of the transcript; once Harbor is done, the whole of it.
    const records = archive ? await wholeTranscripts(jobs, files) : undefined;
    const transcripts = records
      ? new Map([...records].map(([name, text]) => [name, redact(text)]))
      : clean;
    const steps = transcriptSteps(transcripts);
    if (steps && (archive || steps.length > 0)) trial.steps = steps;
    outputs = clean;
    trial.log = trialLog(redact(archive ? stdout : completeLines(stdout)), clean);
    if (archive) {
      if (isDariRun(run) && trial.harness === "pi" && records) {
        await retainDariBilling(jobs, records);
        const bill = records.get(DARI_BILLING);
        if (bill !== undefined) clean.set(DARI_BILLING, bill);
      }
      trial.artifacts.push(...(await saveTrialArtifacts(store, run, index, clean)));
      const result = [...files].find(([name]) => /^solver\/[^/]+\/result\.json$/.test(name));
      if (!result) throw new Error("Harbor did not produce a trial result");
      const parsed = record(JSON.parse(result[1]));
      if (!records) throw new Error("Harbor's transcripts were not read");
      Object.assign(
        trial,
        agentTimingOf(parsed),
        await measureTrial(
          run,
          trial,
          index,
          { records, result: parsed, child },
          {
            modelAuth: context.modelAuth,
            subagentAuth: context.subagentAuth,
            ...(context.gatewayOrgId !== undefined && options.gateway
              ? { gateway: { at: options.gateway, orgId: context.gatewayOrgId } }
              : {}),
            ...(context.dariJudge && options.gateway
              ? { dariJudge: { at: options.gateway, ...context.dariJudge } }
              : {}),
          },
        ),
      );
      const pi = [...records].find(([name]) => name.endsWith("/pi.txt"));
      const failure = pi && piFailure(pi[1]);
      if (failure) throw new Error(`Pi stopped on a model error: ${failure}`);
      if (context.separate) {
        if (agentTimedOut(parsed)) trial.agentTimedOut = true;
        else if (parsed.exception_info)
          throw new Error(
            String(record(parsed.exception_info).exception_message ?? "Harbor trial failed"),
          );
        await persistTrialSolverOutputs(store, run, trial, index, jobs, redact);
      } else {
        applyVerifierScoring(trial, parsed, clean);
      }
    }
    // Trials share one record: live output waits ten seconds or a second per trial, if longer.
    if (!archive && Date.now() - lastSave < interval) return;
    const snapshot = JSON.stringify(trial);
    if (snapshot !== lastSnapshot) {
      await save();
      lastSnapshot = snapshot;
      lastSave = Date.now();
    }
  };
  const timer = setInterval(() => {
    options.heartbeat?.();
    if (refreshing) return;
    refreshing = true;
    polling = polling
      .then(() => activity.publish().catch(() => undefined))
      .then(() => refresh(false))
      .catch(() => undefined)
      .finally(() => {
        refreshing = false;
      });
  }, options.pollMs ?? 3000);
  try {
    const timeoutMs = trialTimeouts(run.agentMinutes, run.taskMinutes).harborMs;
    const trialSignal = AbortSignal.any([context.guard.signal, AbortSignal.timeout(timeoutMs)]);
    await context.guard.watch(
      runNativeTrial({
        taskPath,
        jobsPath: jobs,
        jobName: "solver",
        environment: run.sandbox,
        agent: context.agent,
        model,
        agentArguments: context.agentArguments,
        conditionArguments: conditionArguments(run.condition, context.trial.harness),
        extraAllowedHosts: context.extraAllowedHosts,
        verifierEnv: context.verifierEnv,
        ...(context.judgeWindow ? { judgeWindow: context.judgeWindow } : {}),
        disableVerification: context.separate,
        env: child,
        signal: trialSignal,
        ...(options.taskEnvFactory ? { taskEnvFactory: options.taskEnvFactory } : {}),
        onActivity: activity.record,
        onOutput: (_stream, chunk) => {
          stdout = `${stdout}${chunk}`.slice(-200_000);
        },
      }),
    );
    clearInterval(timer);
    await polling;
    await activity.publish(true).catch(() => undefined);
    await refresh(true);
    if (context.separate) return undefined;
    trial.status = "completed";
    return run.explainFailures
      ? await failureMaterial({ taskPath, jobs, files: outputs, trial }, { ...options, redact })
      : undefined;
  } catch (error) {
    clearInterval(timer);
    await polling;
    if (trial.artifacts.length === 0) await refresh(true).catch(() => undefined);
    throw error;
  } finally {
    clearInterval(timer);
    await polling;
    trial.log = trialLog(redact(stdout), outputs);
  }
}
