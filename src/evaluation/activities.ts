import { Context, type Info } from "@temporalio/activity";
import type { ArtifactStore } from "../artifacts/index.js";
import type { EvaluationBlocked, TrialGuardOutcome } from "../contracts/evaluation-guard.js";
import type { Vault } from "../db/vault.js";
import { runCommand } from "../lib/process.js";
import { holdingBuildSlot, holdingCapacity, templateLease } from "../sandbox/capacity.js";
import type { SandboxCallback } from "../sandbox/contracts.js";
import { registryLoginLease } from "../sandbox/registry-lease.js";
import { createDaytonaTaskEnvDriver } from "../sandbox/task-env/daytona.js";
import { createE2BTaskEnvDriver } from "../sandbox/task-env/e2b.js";
import type { TrialGateway } from "./cost/gateway.js";
import {
  failEvaluation,
  failTrial,
  finishEvaluation,
  requeueUnsolvedTrial,
  setEvaluationBlocked,
  startEvaluation,
} from "./lifecycle.js";
import { prepareTaskImages } from "./prepare.js";
import { explainTrialFailure } from "./summaries/failure-summary.js";
import { type ModelSummaryRequest, summarizeModels } from "./summaries/model-summary.js";
import { auditTask, type TaskAuditRequest } from "./summaries/task-audit.js";
import { gradeTrial } from "./trials/grade.js";
import { environmentSecrets, redactOutput } from "./trials/output.js";
import { executeTrial, type RunnerOptions } from "./trials/runner.js";
import type { EvaluationInput, FailedTrial } from "./types.js";

export interface EvaluationActivities {
  startSolverEvaluation(input: EvaluationInput): Promise<number>;
  /** Builds the one task in `input`'s images before its trials; returns what it built. */
  prepareTaskImages(input: EvaluationInput): Promise<string>;
  runSolverTrial(
    input: EvaluationInput,
    index: number,
  ): Promise<{ needsGrading: boolean; outcome?: TrialGuardOutcome }>;
  /** Grades or re-grades a trial from its persisted solver artifacts without re-running the solver. */
  gradeSolverTrial(input: EvaluationInput, index: number): Promise<TrialGuardOutcome>;
  explainSolverTrial(trial: FailedTrial): Promise<void>;
  auditSolverTask(request: TaskAuditRequest): Promise<void>;
  summarizeSolverModels(request: ModelSummaryRequest): Promise<void>;
  failSolverTrial(input: EvaluationInput, index: number, error?: string): Promise<void>;
  setEvaluationBlocked(input: EvaluationInput, blocked: EvaluationBlocked | null): Promise<void>;
  requeueUnsolvedTrial(input: EvaluationInput, index: number): Promise<boolean>;
  finishSolverEvaluation(input: EvaluationInput): Promise<void>;
  failSolverEvaluation(input: EvaluationInput): Promise<void>;
}
/** Whether Temporal runs another attempt if this one fails; an unknown policy counts as no. */
function retries({ attempt, retryPolicy }: Info): boolean {
  const maximum = retryPolicy?.maximumAttempts;
  return maximum !== undefined && (maximum === 0 || attempt < maximum);
}

/** The organization whose sandbox and model account limits a run counts against. */
const orgOf = (input: EvaluationInput) => input.credentialOrgId ?? input.credentialOwnerId;

export function createEvaluationActivities(
  store: ArtifactStore,
  vault?: Vault,
  snapshotLink?: SandboxCallback,
  stopping?: AbortSignal,
  /** The model gateway API keys' trials call; without it, those trials are refused. */
  gateway?: TrialGateway,
): EvaluationActivities {
  const heartbeating = async <T>(
    input: EvaluationInput,
    run: (options: RunnerOptions) => Promise<T>,
  ): Promise<T> => {
    const context = Context.current();
    const org = orgOf(input);
    const id = input.credentials?.sandboxCredentialId;
    let taskEnvFactory: RunnerOptions["taskEnvFactory"];
    if (vault && org && id && input.sandbox === "e2b") {
      const lease = templateLease(vault.records, org, id);
      taskEnvFactory = () => createE2BTaskEnvDriver({ lease });
    }
    if (vault && org && id && input.sandbox === "daytona") {
      const lease = registryLoginLease(vault.records, org, id);
      taskEnvFactory = () => createDaytonaTaskEnvDriver({ lease });
    }
    const timer = setInterval(() => context.heartbeat(), 10_000);
    try {
      return await run({
        ...(vault ? { vault } : {}),
        ...(taskEnvFactory ? { taskEnvFactory } : {}),
        ...(snapshotLink ? { snapshotLink } : {}),
        ...(stopping ? { stopping } : {}),
        ...(gateway ? { gateway } : {}),
        signal: context.cancellationSignal,
        heartbeat: () => context.heartbeat(),
      });
    } finally {
      clearInterval(timer);
    }
  };
  // A trial's sandbox holds a slot of the sandbox account and of the model credential its agent
  // calls; building images calls no model.
  const limited = async <T>(input: EvaluationInput, usesModel: boolean, run: () => Promise<T>) => {
    const orgId = orgOf(input);
    const ids = input.credentials;
    if (!vault || !orgId || !ids) return run();
    return holdingCapacity(
      vault,
      orgId,
      [
        ...new Set([
          ids.sandboxCredentialId,
          ...(usesModel
            ? [ids.modelCredentialId, ...(input.subagent ? [input.subagent.credentialId] : [])]
            : []),
        ]),
      ],
      run,
    );
  };
  // Building a task's images also holds one of the sandbox account's build slots.
  const building = async <T>(input: EvaluationInput, run: () => Promise<T>) => {
    const orgId = orgOf(input);
    if (!vault || !orgId) return run();
    return holdingBuildSlot(vault, orgId, input.credentials?.sandboxCredentialId, run);
  };
  // How the failure explanation, task audit and model summary run their model command.
  const summarizing = () => ({
    command: runCommand,
    ...(vault ? { vault } : {}),
    redact: (text: string) => redactOutput(text, environmentSecrets(process.env)),
    signal: Context.current().cancellationSignal,
  });
  return {
    startSolverEvaluation: (input) => startEvaluation(store, input),
    prepareTaskImages: (input) =>
      heartbeating(input, (options) =>
        building(input, () =>
          limited(input, false, () => prepareTaskImages(store, input, options)),
        ),
      ),
    runSolverTrial: (input, index) =>
      heartbeating(input, (options) =>
        limited(input, true, () =>
          executeTrial(store, input, index, { ...options, retry: retries(Context.current().info) }),
        ),
      ),
    gradeSolverTrial: (input, index) =>
      heartbeating(input, (options) =>
        limited(input, false, () =>
          gradeTrial(store, input, index, { ...options, retry: retries(Context.current().info) }),
        ),
      ),
    explainSolverTrial: (trial) => explainTrialFailure(store, trial, summarizing()),
    auditSolverTask: (request) => auditTask(store, request, summarizing()),
    summarizeSolverModels: (request) => summarizeModels(store, request, summarizing()),
    failSolverTrial: (input, index, error) => failTrial(store, input, index, error),
    setEvaluationBlocked: (input, blocked) => setEvaluationBlocked(store, input, blocked),
    requeueUnsolvedTrial: (input, index) => requeueUnsolvedTrial(store, input, index),
    finishSolverEvaluation: (input) => finishEvaluation(store, input),
    failSolverEvaluation: (input) =>
      failEvaluation(
        store,
        input,
        "Worker interrupted or timed out. This evaluation will not retry automatically; sandbox cleanup may require operator verification.",
      ),
  };
}
