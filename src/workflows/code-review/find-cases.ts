import { isCancellation } from "@temporalio/workflow";
import type { ReviewBatchProgress } from "../../code-review/batch.js";
import type { reviewDatasetActivities } from "../../generation/review/activities.js";
import type { DatasetKey, StepResult } from "../../generation/review/types.js";

type Steps = Pick<
  ReturnType<typeof reviewDatasetActivities>,
  "discoverFixes" | "traceFix" | "generateValidationCase" | "publishCase"
>;

/**
 * Traces later fixes until enough original PRs are found, then verifies each one and saves it as a
 * task awaiting review. Steps run one at a time, and none starts once spending has stopped.
 * `state` is the batch's progress; `report` saves it after every step. A report that cannot be saved
 * does not end the batch, since the next one carries everything it would have shown.
 */
export async function findCases(
  key: DatasetKey,
  steps: Steps,
  state: ReviewBatchProgress,
  report: () => Promise<void>,
): Promise<void> {
  const progress = () =>
    report().catch((error: unknown) => {
      if (isCancellation(error)) throw error;
    });
  const { fixes, limit } = await steps.discoverFixes(key);
  Object.assign(state, { phase: "mining", fixes: fixes.length });
  await progress();
  const sources = new Map<number, number[]>();
  for (const fix of fixes) {
    if (state.stopped || sources.size === limit) break;
    const traced = await settled(steps.traceFix(key, fix));
    state.read++;
    if (traced.status === "ok") {
      if (!sources.has(traced.original))
        state.originals.push({ pull: traced.original, status: "queued" });
      sources.set(traced.original, [...(sources.get(traced.original) ?? []), fix]);
    } else {
      if (traced.status === "stopped") state.stopped = true;
      state.skipped.push({
        pull: fix,
        ...(traced.status === "rejected" && { reason: traced.reason }),
      });
    }
    await progress();
  }

  state.phase = "verification";
  // Once spending stops, the rest stay queued: the finished batch shows them as never checked.
  for (const original of state.originals) {
    if (state.stopped) break;
    original.status = "checking";
    await progress();
    const verified = await settled(
      steps.generateValidationCase(key, original.pull, sources.get(original.pull) ?? []),
    );
    if (verified.status === "ok") {
      // A verified case that cannot be saved is lost with the batch's private records.
      const caseId = await settled(
        steps.publishCase(key, original.pull).then((id) => ({ status: "ok" as const, id })),
      );
      if (caseId.status === "ok") Object.assign(original, { status: "task", caseId: caseId.id });
      else original.status = "failed";
    } else if (verified.status === "rejected") {
      Object.assign(original, { status: "rejected", reason: verified.reason });
    } else {
      if (verified.status === "stopped") state.stopped = true;
      original.status = "failed";
    }
  }
}

/** A step whose answer never arrived has an unknown cost, so it ends spending like a refusal. */
async function settled<T>(step: Promise<StepResult<T>>): Promise<StepResult<T>> {
  try {
    return await step;
  } catch (error) {
    if (isCancellation(error)) throw error;
    return { status: "stopped" };
  }
}
