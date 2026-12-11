import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationFailure } from "@temporalio/common";
import type { ArtifactStore } from "../../artifacts/index.js";
import { trialTimeouts } from "../../contracts/agent-limit.js";
import { scopeOf } from "../../contracts/evaluation-scope.js";
import type { CredentialInfo } from "../../db/credentials.js";
import type { Vault } from "../../db/vault.js";
import type { SandboxCallback } from "../../generation/pipeline/sandbox-job.js";
import type { HarborOutputGuard } from "../../harnesses/harbor/output-guard.js";
import { runCommand } from "../../lib/process.js";
import { DARI_BILLING, retainDariBilling } from "../cost/dari/billing.js";
import { isDariRun } from "../cost/dari/cost.js";
import { measureTrial, type TrialGateway } from "../cost/gateway.js";
import { RepeatSpendError } from "../store.js";
import { failureMaterial, keepFailureMaterial } from "../summaries/failure-material.js";
import type { EvaluationInput, EvaluationRun, EvaluationTrial } from "../types.js";
import { agentTimingOf } from "./agent-timing.js";
import { saveTrialArtifacts } from "./artifacts.js";
import { claimTrial, WorkerStoppingError } from "./claim.js";
import {
  blockedScores,
  collectOutput,
  completeLines,
  environmentSecrets,
  piFailure,
  record,
  redactOutput,
  timeLimitScores,
  trialLog,
  verifierRewards,
  wholeTranscripts,
} from "./output.js";
import { setUpTrial } from "./setup.js";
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
  /**
   * Another attempt follows if this one throws: a trial whose setup fails before its solver
   * starts is then returned to the queue for it, unless the failure is final (refuseTrial).
   */
  retry?: boolean;
  /** Aborts when the worker is being stopped: a trial not yet solving then leaves for another. */
  stopping?: AbortSignal;
}

/**
 * Runs one trial of a started evaluation under this attempt's claim (claimTrial), so the solver
 * starts at most once however often the trial is delivered. A retryable failure before the solver
 * starts, or the worker stopping then, returns the claim for the next attempt. Every save replaces
 * only this trial, so trials running in parallel never overwrite each other. A trial that failed
 * its tests keeps the material explainTrialFailure reads before it is saved.
 */
export async function executeTrial(
  store: ArtifactStore,
  input: EvaluationInput,
  index: number,
  options: RunnerOptions = {},
): Promise<void> {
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
  try {
    const signals = [options.signal, stopping].filter((signal) => signal !== undefined);
    const ready = await setUpTrial(store, input, run, trial, index, root, secrets, {
      ...options,
      ...(signals.length > 0 ? { setupSignal: AbortSignal.any(signals) } : {}),
      command,
      env: environment,
    });
    if (stopping?.aborted) throw new WorkerStoppingError();
    await claim.startSolver();
    solving = true;
    const solver = { store, run, trial, index, save, command, redact, options };
    const material = await runTrial({ ...solver, ...ready });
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
    // Only the solver's own failures can be a provider's block; setup failures stay unscored.
    const blocked = solving ? blockedScores(failure.message) : undefined;
    // A timed-out agent's trial can still fail after its scores were read (Harbor's exit status).
    Object.assign(trial, blocked ?? { status: "failed" }, { error: failure.message });
    delete trial.agentTimedOut;
    delete trial.verifierTimedOut;
  } finally {
    try {
      if (!retrying) {
        trial.finishedAt = new Date().toISOString();
        await save();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  options.signal?.throwIfAborted();
}

async function runTrial(context: {
  store: ArtifactStore;
  run: EvaluationRun;
  trial: EvaluationTrial;
  index: number;
  save: () => Promise<void>;
  taskPath: string;
  jobs: string;
  guard: HarborOutputGuard;
  model: string;
  agent: string;
  agentArguments: string[];
  modelAuth: CredentialInfo["auth"];
  /** The auth of the credential serving the run's subagent model, when it has one. */
  subagentAuth?: CredentialInfo["auth"];
  /** The organization a gateway trial's calls were recorded under. */
  gatewayOrgId?: number;
  /** The Dari connection the trial's LLM judge called with, whose usage Dari reports. */
  dariJudge?: { orgId: number; credentialId: string };
  child: NodeJS.ProcessEnv;
  extraAllowedHosts?: readonly string[];
  verifierEnv?: readonly string[];
  command: typeof runCommand;
  redact: (text: string) => string;
  options: RunnerOptions;
}): Promise<string | undefined> {
  const { store, run, trial, index, save, taskPath, jobs, model, child, command, redact, options } =
    context;
  let stdout = "";
  let outputs = new Map<string, string>();
  let polling = Promise.resolve();
  let refreshing = false;
  let lastSnapshot = "";
  let lastSave = 0;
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
    trial.steps = transcriptSteps(transcripts) ?? trial.steps;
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
      trial.rewards = verifierRewards(parsed);
      const stopped = timeLimitScores(parsed);
      if (stopped) Object.assign(trial, stopped);
      else if (parsed.exception_info)
        throw new Error(
          String(record(parsed.exception_info).exception_message ?? "Harbor trial failed"),
        );
      const pi = [...records].find(([name]) => name.endsWith("/pi.txt"));
      const failure = pi && piFailure(pi[1]);
      if (failure) throw new Error(`Pi stopped on a model error: ${failure}`);
      if (Object.keys(trial.rewards).length === 0)
        throw new Error("Harbor returned no verifier scores");
    }
    // Trials share one record: live output waits ten seconds or a second per trial, if longer.
    const interval = options.progressMs ?? Math.max(10_000, run.trials.length * 1_000);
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
      .then(() => refresh(false))
      .catch(() => undefined)
      .finally(() => {
        refreshing = false;
      });
  }, options.pollMs ?? 3000);
  try {
    const result = await context.guard.watch(
      command(
        "harbor",
        solverArguments(
          taskPath,
          jobs,
          { agent: context.agent, model, agentArguments: context.agentArguments },
          run.sandbox,
          context.extraAllowedHosts,
          context.verifierEnv,
          { condition: run.condition, harness: context.trial.harness },
        ),
        {
          env: child,
          cwd: taskPath,
          timeoutMs: trialTimeouts(run.agentMinutes, run.taskMinutes).harborMs,
          allowFailure: true,
          signal: context.guard.signal,
          onOutput: (_stream, chunk) => {
            stdout = `${stdout}${Buffer.from(chunk).toString("utf8")}`.slice(-200_000);
          },
        },
      ),
    );
    clearInterval(timer);
    await polling;
    await refresh(true);
    if (result.exitCode !== 0) throw new Error(`Harbor exited with status ${result.exitCode}`);
    trial.status = "completed";
    if (!run.explainFailures) return undefined;
    return await failureMaterial({ taskPath, jobs, files: outputs, trial }, { ...options, redact });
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
