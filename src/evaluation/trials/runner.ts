import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationFailure } from "@temporalio/common";
import type { ArtifactStore } from "../../artifacts/index.js";
import { trialTimeouts } from "../../contracts/agent-limit.js";
import { scopeOf } from "../../contracts/evaluation-scope.js";
import type { TrialActivity } from "../../contracts/trial-activity.js";
import type { Vault } from "../../db/vault.js";
import { hasSeparateVerifier, readTaskConfig } from "../../harnesses/harbor/task-safety.js";
import { runCommand } from "../../lib/process.js";
import type { SandboxCallback } from "../../sandbox/contracts.js";
import { DARI_BILLING, retainDariBilling } from "../cost/dari/billing.js";
import { isDariRun } from "../cost/dari/cost.js";
import { measureTrial, type TrialGateway } from "../cost/gateway.js";
import { RepeatSpendError } from "../store.js";
import { failureMaterial, keepFailureMaterial } from "../summaries/failure-material.js";
import type { EvaluationInput, EvaluationRun, EvaluationTrial } from "../types.js";
import { trialActivityStream } from "./activity.js";
import { agentTimingOf } from "./agent-timing.js";
import { saveTrialArtifacts } from "./artifacts.js";
import { claimTrial, WorkerStoppingError } from "./claim.js";
import {
  agentTimedOut,
  applyVerifierScoring,
  blockedScores,
  collectOutput,
  environmentSecrets,
  piFailure,
  record,
  redactOutput,
  trialLog,
  wholeTranscripts,
} from "./output.js";
import { setUpTrial } from "./setup.js";
import { persistTrialSolverOutputs } from "./solver-archive.js";
import { solverArguments } from "./solver-arguments.js";
import { transcriptSteps } from "./transcript.js";

export interface RunnerOptions {
  command?: typeof runCommand;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  heartbeat?: () => void;
  pollMs?: number;
  /** The least time between saves of a running trial's live output; scales with trial count. */
  progressMs?: number;
  vault?: Pick<Vault, "credentials" | "batches">;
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
): Promise<{ needsGrading: boolean }> {
  // The last attempt runs to the end on a stopping worker, since nothing would take it over.
  const stopping = options.retry ? options.stopping : undefined;
  if (stopping?.aborted) throw new WorkerStoppingError();
  const claim = await claimTrial(store, input, index);
  const { run, trial, save, saveActivity } = claim;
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
    });
    const separate = hasSeparateVerifier(await readTaskConfig(ready.taskPath));
    if (stopping?.aborted) throw new WorkerStoppingError();
    await claim.startSolver();
    solving = true;
    const solver = { store, run, trial, index, saveActivity, command, redact, options, separate };
    const material = await runTrial({ ...solver, ...ready });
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
  return { needsGrading };
}

type RunTrialContext = {
  store: ArtifactStore;
  run: EvaluationRun;
  trial: EvaluationTrial;
  index: number;
  saveActivity: (activity: TrialActivity) => Promise<void>;
  separate: boolean;
  command: typeof runCommand;
  redact: (text: string) => string;
  options: RunnerOptions;
} & Awaited<ReturnType<typeof setUpTrial>>;

async function runTrial(context: RunTrialContext): Promise<string | undefined> {
  const {
    store,
    run,
    trial,
    index,
    saveActivity,
    taskPath,
    jobs,
    model,
    child,
    command,
    redact,
    options,
  } = context;
  let stdout = "";
  let outputs = new Map<string, string>();
  let polling: Promise<void> | undefined;
  const activity = trialActivityStream();
  let lastSnapshot = activity.snapshot();
  let lastSave = 0;
  const archive = async () => {
    const files = await collectOutput(jobs);
    const clean = new Map([...files].map(([name, text]) => [name, redact(text)]));
    const records = await wholeTranscripts(jobs, files);
    trial.steps =
      transcriptSteps(new Map([...records].map(([name, text]) => [name, redact(text)]))) ??
      trial.steps;
    outputs = clean;
    trial.activity = activity.snapshot();
    if (isDariRun(run) && trial.harness === "pi") {
      await retainDariBilling(jobs, records);
      const bill = records.get(DARI_BILLING);
      if (bill !== undefined) clean.set(DARI_BILLING, bill);
    }
    trial.artifacts.push(...(await saveTrialArtifacts(store, run, index, clean)));
    const result = [...files].find(([name]) => /^solver\/[^/]+\/result\.json$/.test(name));
    if (!result) throw new Error("Harbor did not produce a trial result");
    const parsed = record(JSON.parse(result[1]));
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
  };
  // Keep live writes bounded and confined to this trial's metadata; archive output only at exit.
  const interval = options.progressMs ?? Math.max(10_000, run.trials.length * 1_000);
  const refreshActivity = async () => {
    const snapshot = activity.snapshot();
    if (snapshot === lastSnapshot) return;
    if (snapshot.phase === lastSnapshot.phase && Date.now() - lastSave < interval) return;
    await saveActivity(snapshot);
    lastSnapshot = snapshot;
    lastSave = Date.now();
  };
  const timer = setInterval(() => {
    options.heartbeat?.();
    if (polling) return;
    polling = refreshActivity()
      .catch(() => undefined)
      .finally(() => {
        polling = undefined;
      });
  }, options.pollMs ?? 3000);
  try {
    const result = await context.guard.watch(
      command(
        "harbor",
        [
          ...solverArguments(
            taskPath,
            jobs,
            { agent: context.agent, model, agentArguments: context.agentArguments },
            run.sandbox,
            context.extraAllowedHosts,
            context.verifierEnv,
            {
              condition: run.condition,
              harness: context.trial.harness,
              disableVerification: context.separate,
            },
          ),
          "--plugin",
          "selfbench_activity:TrialActivity",
        ],
        {
          env: child,
          cwd: taskPath,
          timeoutMs: trialTimeouts(run.agentMinutes, run.taskMinutes).harborMs,
          allowFailure: true,
          signal: context.guard.signal,
          onOutput: (stream, chunk) => {
            const text = Buffer.from(chunk).toString("utf8");
            if (stream === "stdout") activity.push(text);
            stdout = `${stdout}${text}`.slice(-200_000);
          },
        },
      ),
    );
    clearInterval(timer);
    await polling;
    await archive();
    if (result.exitCode !== 0) throw new Error(`Harbor exited with status ${result.exitCode}`);
    if (context.separate) return undefined;
    trial.status = "completed";
    return run.explainFailures
      ? await failureMaterial({ taskPath, jobs, files: outputs, trial }, { ...options, redact })
      : undefined;
  } catch (error) {
    clearInterval(timer);
    await polling;
    if (trial.artifacts.length === 0) await archive().catch(() => undefined);
    throw error;
  } finally {
    clearInterval(timer);
    await polling;
    trial.log = trialLog(redact(stdout), outputs);
  }
}
