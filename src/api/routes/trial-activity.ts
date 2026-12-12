import type { ServerResponse } from "node:http";
import type { EvaluationRun } from "../../contracts/evaluation.js";
import {
  type LiveTrial,
  maxTrialActions,
  trialActions,
  trialPhases,
} from "../../contracts/trial-activity.js";
import type { EvaluationDataset } from "../../evaluation/dataset.js";
import { sendJson } from "../http.js";

/** Project only the selected trial's allowlisted activity from its already scoped run. */
export async function sendTrialActivity(
  response: ServerResponse,
  url: URL,
  dataset: Pick<EvaluationDataset, "visible">,
  run: EvaluationRun | undefined,
) {
  response.setHeader("cache-control", "no-store");
  const [visible] = run && !run.deletedAt ? ((await dataset.visible?.([run]))?.runs ?? [run]) : [];
  const { searchParams } = url;
  const trial = visible?.trials.find(
    (candidate) =>
      candidate.runId === searchParams.get("runId") &&
      candidate.taskId === searchParams.get("taskId") &&
      candidate.harness === searchParams.get("harness"),
  );
  if (!trial || !visible) {
    sendJson(response, 404, { error: "Trial not found" });
    return;
  }
  let phase: LiveTrial["phase"] = "finished";
  if (visible.status === "queued" || visible.status === "running") {
    if (trial.status === "queued") phase = "queued";
    if (trial.status === "running") {
      phase =
        trialPhases.find((value) => value === trial.activity?.phase) ??
        (trial.solverStartedAt ? "waiting" : "preparing");
      if (trial.solverArchiveKey && phase !== "grading") phase = "awaiting-grading";
    }
  }
  const actions = Array.isArray(trial.activity?.actions)
    ? trial.activity.actions
        .slice(-maxTrialActions)
        .filter((action) => trialActions.includes(action))
    : [];
  sendJson(response, 200, { phase, actions } satisfies LiveTrial);
}
