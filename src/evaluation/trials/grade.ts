import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationFailure } from "@temporalio/common";
import type { ArtifactStore } from "../../artifacts/index.js";
import { trialTimeouts } from "../../contracts/agent-limit.js";
import type { TrialGuardOutcome } from "../../contracts/evaluation-guard.js";
import { scopeOf } from "../../contracts/evaluation-scope.js";
import { gatewayConnection } from "../../gateway/connection.js";
import { hostVariables } from "../../harnesses/harbor/host-variables.js";
import { startFromTaskImages } from "../../harnesses/harbor/registry-pull.js";
import {
  prepareHarborRun,
  readTaskConfig,
  refuseWithoutRetry,
} from "../../harnesses/harbor/task-safety.js";
import { runNativeRegrade } from "../../harnesses/native/trial-runner.js";
import { runCommand } from "../../lib/process.js";
import { failureMessage } from "../../lib/transport.js";
import { checkResources, requestedResources } from "../../sandbox/resources.js";
import { credentialExecution } from "../execution.js";
import { getEvaluation, requireEvaluations, updateEvaluation } from "../store.js";
import { failureMaterial, keepFailureMaterial } from "../summaries/failure-material.js";
import { unpackTrialTask } from "../task-bundle.js";
import type { EvaluationInput, EvaluationRun, EvaluationTrial } from "../types.js";
import { saveTrialArtifacts } from "./artifacts.js";
import { WorkerStoppingError } from "./claim.js";
import { gatewayTrialTag } from "./gateway.js";
import { judgeCompatibilityRefusal, judgeEnvironment, judgeTrial } from "./judge.js";
import { judgeAccess } from "./judge-grant.js";
import {
  applyVerifierScoring,
  collectOutput,
  environmentSecrets,
  record,
  redactOutput,
  trialLog,
} from "./output.js";
import { refuseTrial } from "./refusal.js";
import type { RunnerOptions } from "./runner.js";
import { restoreSolverArchive } from "./solver-archive.js";

const GRADING_MARKER = "\n\n=== Grading ===\n";

/**
 * Grades or re-grades one trial from its persisted solver archive (`trial.solverArchiveKey`)
 * without starting an agent sandbox or spending solver model tokens.
 */
export async function gradeTrial(
  store: ArtifactStore,
  input: EvaluationInput,
  index: number,
  options: RunnerOptions = {},
): Promise<TrialGuardOutcome> {
  const stopping = options.retry ? options.stopping : undefined;
  if (stopping?.aborted) throw new WorkerStoppingError();
  const run = await getEvaluation(store, input, input.id);
  const existing = run?.trials[index];
  if (!run || !existing) throw refuseTrial("Evaluation record is missing");
  if (run.deletedAt)
    return { outcome: "failed", phase: "grade", error: "Evaluation deleted", solverStarted: true };
  const archiveKey = existing.solverArchiveKey;
  if (!archiveKey) throw refuseTrial("Trial has no persisted solver artifacts to grade");
  const root = await mkdtemp(join(tmpdir(), "selfbench-grade-"));
  const command = options.command ?? runCommand;
  const environment = options.env ?? process.env;
  const secrets = environmentSecrets(environment);
  const redact = (text: string) => redactOutput(text, secrets);
  let retrying = false;
  let resultOutcome: TrialGuardOutcome = {
    outcome: "graded",
    phase: "grade",
    solverStarted: true,
    solverArchiveKey: archiveKey,
  };
  try {
    const signals = [options.signal, stopping].filter((signal) => signal !== undefined);
    const setupSignal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
    const ready = await setUpGrading(store, input, run, existing, index, root, secrets, {
      ...options,
      ...(setupSignal ? { setupSignal } : {}),
      command,
      env: environment,
    });
    if (stopping?.aborted) throw new WorkerStoppingError();
    await restoreSolverArchive(store, archiveKey, ready.sourceDir);

    if (existing.status === "running" && existing.claim) {
      await requireEvaluations(store)
        .saveTrialActivity(input, input.id, index, existing.claim, {
          phase: "grading",
          actions: existing.activity?.actions ?? [],
        })
        .catch(() => undefined);
    }
    let stdout = "";
    const timeoutMs = trialTimeouts(input).harborMs;
    const regradeSignal = AbortSignal.any([ready.guard.signal, AbortSignal.timeout(timeoutMs)]);
    await ready.guard.watch(
      runNativeRegrade({
        sourcePath: ready.sourceDir,
        taskPath: ready.taskPath,
        trialsDir: join(ready.jobs, "solver"),
        trialName: "grade",
        // The provider this grade runs on, which a re-grade may have moved from the solver's.
        environment: input.sandbox,
        verifierEnv: ready.verifierEnv,
        ...(ready.judgeWindow ? { judgeWindow: ready.judgeWindow } : {}),
        env: ready.child,
        signal: regradeSignal,
        ...(options.taskEnvFactory ? { taskEnvFactory: options.taskEnvFactory } : {}),
        onOutput: (_stream, chunk) => {
          stdout = `${stdout}${chunk}`.slice(-200_000);
        },
      }),
    );
    const files = await collectOutput(ready.jobs);
    const clean = new Map([...files].map(([name, text]) => [name, redact(text)]));
    const resultFile = [...files].find(([name]) => /^solver\/[^/]+\/result\.json$/.test(name));
    if (!resultFile) throw new Error("Verifier regrade did not produce a trial result");
    const parsed = record(JSON.parse(resultFile[1]));

    const graded: EvaluationTrial = { ...existing, rewards: { ...existing.rewards } };
    delete graded.verifierTimedOut;
    applyVerifierScoring(graded, parsed, clean);
    const now = new Date().toISOString();
    // Stored files never change, so each grade, and each retry of one, writes its own folder.
    const folder = `grade-${Date.parse(now)}`;
    const savedArtifacts = await saveTrialArtifacts(
      store,
      run,
      index,
      new Map([...clean].map(([name, text]) => [`${folder}/${name}`, text])),
    );
    const verifierSection = trialLog(redact(stdout), clean);
    const material = run.explainFailures
      ? await failureMaterial(
          { taskPath: ready.taskPath, jobs: ready.jobs, files: clean, trial: graded },
          { ...options, redact },
        )
      : undefined;
    if (material !== undefined)
      await keepFailureMaterial(store, { ...scopeOf(input), id: input.id, index }, material);
    if (graded.verifierTimedOut || graded.agentTimedOut || graded.cyberBlocked) {
      resultOutcome = { ...resultOutcome, outcome: "unproven" };
    }
    await updateEvaluation(store, input, input.id, (latest) => {
      if (options.signal?.aborted) return false;
      const current = latest.trials[index];
      // A purge (purgeTrials) may have deleted the archive while this graded; its rows stay purged.
      if (!current?.solverArchiveKey) return false;
      // Graded against the task's current version: the result now belongs to that version.
      if (ready.task.replaces !== undefined) current.runId = ready.task.runId;
      current.rewards = graded.rewards;
      if (graded.rubric) current.rubric = graded.rubric;
      else delete current.rubric;
      if (graded.verifierTimedOut) current.verifierTimedOut = true;
      else delete current.verifierTimedOut;
      current.gradedAt = now;
      current.status = "completed";
      current.finishedAt ??= now;
      delete current.error;
      delete current.failureSummary;
      current.log = mergeGradingLog(current.log, verifierSection);
      // The trial lists only its latest grade's files.
      const earlier = new RegExp(`^${index}/grade(-\\d+)?/`);
      current.artifacts = [
        ...new Set([...current.artifacts.filter((name) => !earlier.test(name)), ...savedArtifacts]),
      ];
      if (latest.status === "failed" && latest.trials.every((t) => t.status === "completed"))
        latest.status = "completed";
    });
  } catch (error) {
    const stopped = stopping?.aborted === true;
    const failure = stopped
      ? new WorkerStoppingError()
      : new Error(redact(error instanceof Error ? failureMessage(error) : "Verifier failed"));
    retrying =
      options.retry === true &&
      !options.signal?.aborted &&
      (stopped || !(error instanceof ApplicationFailure && error.nonRetryable));
    if (retrying) throw failure;
    // Preserve solverArchiveKey, cost, steps, and timing so the trial can still be re-graded.
    // On an on-demand re-grade of an already-completed trial, never clobber its prior completed
    // verdict or desync the run's status; surface the failure to the regrade workflow instead.
    if (existing.status === "completed") throw failure;
    await updateEvaluation(store, input, input.id, (latest) => {
      const current = latest.trials[index];
      if (!current?.solverArchiveKey || current.status === "completed") return false;
      current.status = "failed";
      current.error = failure.message;
      current.finishedAt ??= new Date().toISOString();
    });
    resultOutcome = { ...resultOutcome, outcome: "failed", error: failure.message };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  options.signal?.throwIfAborted();
  return resultOutcome;
}

async function setUpGrading(
  store: ArtifactStore,
  input: EvaluationInput,
  run: EvaluationRun,
  trial: EvaluationTrial,
  index: number,
  root: string,
  secrets: string[],
  options: RunnerOptions & {
    command: typeof runCommand;
    env: NodeJS.ProcessEnv;
    setupSignal?: AbortSignal;
  },
) {
  const home = join(root, "home");
  await mkdir(home, { mode: 0o700 });
  if (!options.vault) throw refuseTrial("Credential storage unavailable on the worker");
  const execution = await credentialExecution(input, home, options.env, options.vault);
  secrets.push(...execution.secrets);
  const child = execution.child;
  options.setupSignal?.throwIfAborted();
  const task = input.tasks.find(
    (c) => c.taskId === trial.taskId && (c.runId === trial.runId || c.replaces !== undefined),
  );
  if (!task) throw refuseTrial("Evaluation task snapshot is missing");
  const [trialRoot, sourceDir, jobs] = [
    join(root, "trial"),
    join(root, "trial", "source"),
    join(root, "trial", "jobs"),
  ];
  await mkdir(join(jobs, "solver"), { recursive: true });
  const taskPath = await unpackTrialTask(store, input, task, trialRoot, {
    ...(options.snapshotLink ? { snapshotLink: options.snapshotLink } : {}),
    ...(options.setupSignal ? { signal: options.setupSignal } : {}),
  });
  const taskConfig = await readTaskConfig(taskPath).catch(refuseWithoutRetry);
  const fit = checkResources(
    requestedResources(taskConfig),
    execution.sandboxLimits,
    input.sandbox,
  );
  if (fit.errors.length)
    throw refuseTrial(`This task ${fit.errors.join(", ")} (the sandbox credential's limits)`);
  if (task.registry && execution.judge && !options.gateway)
    throw refuseTrial("The model gateway is not configured on this worker");
  // A live trial is graded under its claim; a finished one being re-graded has none.
  const claim = trial.status === "running" ? trial.claim : undefined;
  const judging = judgeAccess(execution, store, input, run, index, claim);
  const judgeConnection =
    task.registry && judging.judge && options.gateway
      ? gatewayConnection(options.gateway.api.url, options.gateway.api.secret, {
          orgId: execution.credential.orgId,
          judge: judging.judge,
          tags: { run: run.id, trial: gatewayTrialTag(run, index), harness: trial.harness },
        })
      : undefined;
  if (judgeConnection) secrets.push(judgeConnection.key);
  const prepared = await prepareHarborRun(taskPath, trialRoot, child, options.signal, {
    published: !!task.registry,
  }).catch(refuseWithoutRetry);
  const judgeConfig = task.registry ? await readTaskConfig(taskPath) : undefined;
  const incompatible =
    judgeConfig && execution.judgeCredential
      ? judgeCompatibilityRefusal(execution.judgeCredential, { config: judgeConfig })
      : undefined;
  if (incompatible) throw refuseTrial(incompatible);
  const judged = judgeConfig
    ? judgeTrial(
        hostVariables(judgeConfig),
        prepared.env,
        judgeConnection ? judgeEnvironment(judgeConnection) : {},
      )
    : { child: prepared.env, verifierEnv: [] };
  if ("refusal" in judged) throw refuseTrial(judged.refusal);
  const pull = await startFromTaskImages(taskPath, task.images, input.sandbox, {
    env: options.env,
    ...(options.snapshotLink ? { callback: options.snapshotLink } : {}),
    ...(options.setupSignal ? { signal: options.setupSignal } : {}),
  });
  if (pull.SELFBENCH_REGISTRY_PASSWORD) secrets.push(pull.SELFBENCH_REGISTRY_PASSWORD);
  const e2b = input.sandbox === "e2b" ? { SELFBENCH_E2B_TEMPLATES_PREPARED: "1" } : {};
  return {
    task,
    taskPath,
    sourceDir,
    jobs,
    child: { ...judged.child, ...pull, ...e2b },
    verifierEnv: judged.verifierEnv,
    ...(task.registry && judging.window ? { judgeWindow: judging.window } : {}),
    guard: prepared.guard,
  };
}

function mergeGradingLog(existing: string, gradingLog: string): string {
  const marker = existing.indexOf(GRADING_MARKER);
  const base = marker >= 0 ? existing.slice(0, marker) : existing;
  if (!gradingLog) return base;
  return base ? `${base}${GRADING_MARKER}${gradingLog}` : gradingLog;
}
