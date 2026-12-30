import type { Client } from "@temporalio/client";
import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError,
} from "@temporalio/common";
import { type EvaluationScope, scopeKey } from "../contracts/evaluation-scope.js";
import { productionRegistryCatalog } from "../harbor/registry/registry-catalog.js";
import type { BenchmarkAddInput } from "./benchmarks/add.js";
import type { StopEvaluation } from "./cancel.js";
import { initialEvaluation } from "./store.js";
import type { ModelSummaryRequest } from "./summaries/model-summary.js";
import type { TaskAuditRequest, TaskRef } from "./summaries/task-audit.js";
import type { EvaluationInput, FailedTrial } from "./types.js";

function evaluationWorkflowId(scope: EvaluationScope, id: string): string {
  return `evaluation/${scopeKey(scope)}/${id}`;
}

export function evaluationStarter(
  client: Client,
  fallbackQueue: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  return async (input: EvaluationInput): Promise<void> => {
    const { modelLabel, trials } = initialEvaluation(input, input.modelName);
    try {
      await client.workflow.start("selfBenchEvaluationRunWorkflow", {
        workflowId: evaluationWorkflowId(input, input.id),
        taskQueue: env.SELFBENCH_EVAL_TASK_QUEUE ?? fallbackQueue,
        args: [input],
        workflowExecutionTimeout: "73 hours",
        // Running Now shows these until a worker writes the run's record.
        memo: { model: modelLabel, trials: trials.length },
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      });
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
    }
  };
}

/** Starts one failed trial's explanation, and tells whether it is running or when it last ended. */
export interface FailureExplainer {
  start(trial: FailedTrial): Promise<void>;
  state(trial: FailedTrial): Promise<{ running: boolean; endedAt?: number }>;
}

/**
 * Explains failed trials under the ID their trial workflow starts it with, so the two never run
 * at once. A finished one may run again: it leaves a trial already explained.
 */
export function failureExplainer(
  client: Client,
  fallbackQueue: string,
  env: NodeJS.ProcessEnv = process.env,
): FailureExplainer {
  const workflowId = (trial: FailedTrial) =>
    `${evaluationWorkflowId(trial, trial.id)}/trial/${trial.index}/explain`;
  return {
    async start(trial) {
      try {
        await client.workflow.start("selfBenchFailedTrialWorkflow", {
          workflowId: workflowId(trial),
          taskQueue: env.SELFBENCH_EVAL_TASK_QUEUE ?? fallbackQueue,
          args: [trial],
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
        });
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
      }
    },
    async state(trial) {
      try {
        const { status, closeTime } = await client.workflow.getHandle(workflowId(trial)).describe();
        return {
          running: status.name === "RUNNING",
          ...(closeTime ? { endedAt: closeTime.getTime() } : {}),
        };
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) return { running: false };
        throw error;
      }
    },
  };
}

/** Starts one task's audit, and tells whether one is running. */
export interface TaskAuditor {
  start(request: TaskAuditRequest): Promise<void>;
  state(request: TaskRef): Promise<{ running: boolean }>;
}

/** Audits a task under one workflow ID per task, so two audits of it never run at once. */
export function taskAuditor(
  client: Client,
  fallbackQueue: string,
  env: NodeJS.ProcessEnv = process.env,
): TaskAuditor {
  // A repository's key is its bare id, so audits running across a deploy keep their workflow IDs.
  const workflowId = ({ runId, taskId, ...scope }: TaskRef) =>
    `audit/${scopeKey(scope)}/${runId}/${taskId}`;
  return {
    async start(request) {
      try {
        await client.workflow.start("selfBenchTaskAuditWorkflow", {
          workflowId: workflowId(request),
          taskQueue: env.SELFBENCH_EVAL_TASK_QUEUE ?? fallbackQueue,
          args: [request],
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
        });
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
      }
    },
    async state(request) {
      try {
        const { status } = await client.workflow.getHandle(workflowId(request)).describe();
        return { running: status.name === "RUNNING" };
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) return { running: false };
        throw error;
      }
    },
  };
}

/** Starts summaries of a scope's configurations, and tells which are being summarized now. */
export interface ModelSummarizer {
  /** False when the scope's summaries were already running, so these were not started. */
  start(request: ModelSummaryRequest): Promise<boolean>;
  /** The configurations the scope's running summaries are of; none when nothing is running. */
  running(scope: EvaluationScope): Promise<string[]>;
}

/**
 * Summarizes configurations under one workflow ID per scope, so a scope's summaries are asked for
 * one request at a time. The workflow's memo names the configurations it summarizes.
 */
export function modelSummarizer(
  client: Client,
  fallbackQueue: string,
  env: NodeJS.ProcessEnv = process.env,
): ModelSummarizer {
  const workflowId = (scope: EvaluationScope) => `model-summaries/${scopeKey(scope)}`;
  return {
    async start(request) {
      try {
        await client.workflow.start("selfBenchModelSummaryWorkflow", {
          workflowId: workflowId(request),
          taskQueue: env.SELFBENCH_EVAL_TASK_QUEUE ?? fallbackQueue,
          args: [request],
          memo: { configurations: request.configurations },
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
        });
        return true;
      } catch (error) {
        if (error instanceof WorkflowExecutionAlreadyStartedError) return false;
        throw error;
      }
    },
    async running(scope) {
      try {
        const { status, memo } = await client.workflow.getHandle(workflowId(scope)).describe();
        if (status.name !== "RUNNING") return [];
        const configurations = memo?.configurations;
        return Array.isArray(configurations)
          ? configurations.filter((entry): entry is string => typeof entry === "string")
          : [];
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) return [];
        throw error;
      }
    },
  };
}

export function evaluationStopper(client: Client): StopEvaluation {
  return async (scope, id) => {
    try {
      await client.workflow.getHandle(evaluationWorkflowId(scope, id)).cancel();
    } catch (error) {
      if (!(error instanceof WorkflowNotFoundError)) throw error;
    }
  };
}

/** Signals a paused/blocked evaluation workflow to resume scheduling; false if not running. */
export type ResumeEvaluation = (scope: EvaluationScope, id: string) => Promise<boolean>;

export function evaluationResumer(client: Client): ResumeEvaluation {
  return async (scope, id) => {
    try {
      await client.workflow.getHandle(evaluationWorkflowId(scope, id)).signal("resumeEvaluation");
      return true;
    } catch (error) {
      if (error instanceof WorkflowNotFoundError) return false;
      throw error;
    }
  };
}

/** Starts on-demand re-grading for an evaluation's trials; returns false if one is already running. */
export type EvaluationRegrader = (input: EvaluationInput, indices: number[]) => Promise<boolean>;

export function evaluationRegrader(
  client: Client,
  fallbackQueue: string,
  env: NodeJS.ProcessEnv = process.env,
): EvaluationRegrader {
  return async (input, indices) => {
    try {
      await client.workflow.start("selfBenchRegradeWorkflow", {
        workflowId: `${evaluationWorkflowId(input, input.id)}/regrade`,
        taskQueue: env.SELFBENCH_EVAL_TASK_QUEUE ?? fallbackQueue,
        args: [input, indices],
        workflowExecutionTimeout: "24 hours",
        workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
      });
      return true;
    } catch (error) {
      if (error instanceof WorkflowExecutionAlreadyStartedError) return false;
      throw error;
    }
  };
}

/**
 * Starts freezing a benchmark's tasks on a worker, one workflow per box at a time. Adding a box
 * that failed starts it again under the same ID.
 */
function benchmarkAdder(
  client: Client,
  fallbackQueue: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  return async (input: BenchmarkAddInput): Promise<void> => {
    try {
      await client.workflow.start("selfBenchBenchmarkAddWorkflow", {
        workflowId: `benchmark-add/${input.id}`,
        taskQueue: env.SELFBENCH_EVAL_TASK_QUEUE ?? fallbackQueue,
        args: [input],
        workflowExecutionTimeout: "2 hours",
        workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
      });
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
    }
  };
}

/** The benchmark routes' dependencies: the add starter and Harbor's registry listing. */
export function benchmarkWiring(client: Client, fallbackQueue: string, env = process.env) {
  const workflowId = (id: number) => `benchmark-add/${id}`;
  return {
    addBenchmark: benchmarkAdder(client, fallbackQueue, env),
    async addRunning(id: number): Promise<boolean> {
      try {
        const { status } = await client.workflow.getHandle(workflowId(id)).describe();
        return status.name === "RUNNING";
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) return false;
        throw error;
      }
    },
    registryCatalog: productionRegistryCatalog(env),
  };
}
