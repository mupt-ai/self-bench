import { proxyActivities } from "@temporalio/workflow";
import { trialTimeouts } from "../../contracts/agent-limit.js";
import type { EvaluationActivities } from "../../evaluation/activities.js";
import type { EvaluationInput } from "../../evaluation/types.js";
import { harbor, record, task } from "../shared/activity-options.js";

// A RepeatSpendError is final: retrying it cannot succeed and must not try to.
const REFUSED = ["RepeatSpendError"];

// One trial is one `harbor run` (trialTimeouts) plus its bundle and artifact transfers. A retry
// reaches Harbor only if no earlier attempt started the solver: one that never claimed the trial,
// returned the claim when its setup failed or its worker began stopping, or was lost with its
// worker before the solver started (executeTrial). Once a solver has started, a retry refuses with
// RepeatSpendError. The last attempt records its own setup failure on the trial.
export const trialActivities = (input: EvaluationInput) =>
  proxyActivities<EvaluationActivities>(
    harbor({
      timeout: trialTimeouts(input.agentMinutes, input.taskMinutes).activityMs,
      attempts: 3,
      final: REFUSED,
      heartbeat: "2 minutes",
    }),
  );

// Grading runs over persisted solver artifacts without calling any solver LLM.
export const gradingActivities = (input: EvaluationInput) =>
  proxyActivities<EvaluationActivities>(
    harbor({
      timeout: trialTimeouts(input.agentMinutes, input.taskMinutes).activityMs,
      attempts: 3,
      heartbeat: "2 minutes",
    }),
  );

// Building a large task's two images from cold takes minutes; retrying once covers a lost worker.
export const prepareActivities = () =>
  proxyActivities<EvaluationActivities>(
    harbor({ timeout: "90 minutes", attempts: 2, heartbeat: "2 minutes" }),
  );

export const evaluationRecords = proxyActivities<EvaluationActivities>(record({ final: REFUSED }));

// One Pi call, which gives up after five minutes, and the write of what it said.
export const explainingEvaluationActivities = proxyActivities<EvaluationActivities>(
  task({ timeout: "10 minutes", attempts: 2 }),
);

// What a person asked for in the app runs once; they can ask again.
export const askedEvaluationActivities = proxyActivities<EvaluationActivities>(
  task({ timeout: "10 minutes", attempts: 1 }),
);

// One Pi call over every chosen configuration's evidence, which may take up to twelve minutes.
export const summarizingEvaluationActivities = proxyActivities<EvaluationActivities>(
  task({ timeout: "15 minutes", attempts: 1 }),
);
