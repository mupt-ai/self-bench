import { setTimeout } from "node:timers/promises";
import { ApiResponseError, requestJson } from "./api-client.js";

export async function startReviewRun(
  path: string,
  body: { requestId: string } & Record<string, unknown>,
  wait: boolean,
) {
  const { requestId } = body;
  let job: Record<string, unknown>;
  try {
    job = parseJob(await requestJson(path, "POST", body, AbortSignal.timeout(30_000)), requestId);
    if (wait) {
      const stopAt = Date.now() + 66 * 60_000;
      let errors = 0;
      while (job.status === "queued" || job.status === "running") {
        if (Date.now() >= stopAt) throw new Error("Stopped waiting for the review.");
        try {
          const value = await requestJson(
            `${path}/${requestId}`,
            "GET",
            undefined,
            AbortSignal.timeout(30_000),
          );
          job = parseJob(value, requestId);
          errors = 0;
        } catch (error) {
          if (
            ++errors >= 3 ||
            (error instanceof ApiResponseError && error.status < 500 && error.status !== 429)
          )
            throw error;
        }
        if (job.status === "queued" || job.status === "running") await setTimeout(3000);
      }
    }
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : "Review request failed."} Review ID: ${requestId}. Use review status to check it; only retry the start with the same --request-id.`,
    );
  }
  console.log(JSON.stringify({ run: job }, null, 2));
  if (wait && job.status === "failed")
    throw new Error(`Review ${requestId} failed: ${String(job.error ?? "See review status.")}`);
  if (
    wait &&
    job.status === "completed" &&
    job.result &&
    typeof job.result === "object" &&
    "score" in job.result &&
    job.result.score === null
  )
    throw new Error(
      `Review ${requestId} finished without a score. See review status for the saved attempt.`,
    );
}

function parseJob(value: Record<string, unknown>, id: string): Record<string, unknown> {
  const job = value.run as Record<string, unknown> | undefined;
  if (
    !job ||
    job.id !== id ||
    !["queued", "running", "completed", "failed"].includes(String(job.status))
  )
    throw new Error("Invalid review status received from SelfBench.");
  return job;
}
