import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { validateValidationBenchRubric } from "../../code-review/grading/validationbench.js";
import type { reviewRunClient } from "../../code-review/run/client.js";
import { type RunOwner, reviewRunSelection } from "../../code-review/run/contracts.js";
import { validationBenchJudgeFamily } from "../../code-review/scoring.js";
import type { reviewStore } from "../../code-review/store.js";
import type { ReviewRunJob } from "../../db/review-run-jobs.js";
import { canonicalJson, sha256 } from "../../lib/hash.js";
import { readBody, sendJson } from "../http.js";

const unsupported = "This deployment needs a generation worker and metered workspace API keys.";

export async function codeReviewJobsRoute(options: {
  request: IncomingMessage;
  response: ServerResponse;
  runId?: string | undefined;
  owner: RunOwner;
  userGithubId: number;
  githubRepoId: number;
  repository: string;
  store: ReturnType<typeof reviewStore>;
  client?: ReturnType<typeof reviewRunClient> | undefined;
}) {
  const { request, response, runId, owner, userGithubId, githubRepoId, repository, store, client } =
    options;
  if (!client) return sendJson(response, 409, { error: unsupported });
  const { jobs } = client;
  await jobs.expire(owner);
  async function view(job: ReviewRunJob, includeResult: boolean, recover = true) {
    if (recover && job.status === "queued") {
      // Recover a booking if the API exited between committing it and notifying Temporal.
      // A duplicate notification is harmless, even across API replicas.
      await client?.dispatch(job).catch(() => undefined);
    }
    return {
      id: job.id,
      status: job.status,
      caseId: job.selection.caseId,
      ...(job.selection.batch && {
        progress: {
          index: job.selection.batch.total - job.selection.batch.remaining.length,
          total: job.selection.batch.total,
        },
      }),
      reviewer: job.selection.reviewer.model,
      createdAt: job.createdAt.toISOString(),
      updatedAt: job.updatedAt.toISOString(),
      budgetUsd: job.selection.maxCostUsd,
      knownCostUsd: job.knownCostUsd,
      totalCostUsd: job.costUnknown ? null : job.knownCostUsd,
      ...(job.error && { error: job.error }),
      ...(includeResult && job.status === "completed" && { result: job.result }),
    };
  }
  if (request.method === "GET") {
    if (runId) {
      const row = await jobs.read({ ...owner, id: runId });
      if (!row) return sendJson(response, 404, { error: "Review run not found." });
      return sendJson(response, 200, { run: await view(row, true) });
    }
    // Metadata only: use the job's individual endpoint for the saved attempt.
    return sendJson(response, 200, {
      runs: await Promise.all((await jobs.list(owner)).map((job) => view(job, false))),
    });
  }
  const selection = await readBody(request, 16384)
    .then((body) => reviewRunSelection.parse(JSON.parse(body.toString())))
    .catch(() => undefined);
  if (!selection)
    return sendJson(response, 400, {
      error:
        "Invalid review run request. Include a request ID, confirm spend, and choose a reviewer and two judges.",
    });
  const key = { ...owner, id: selection.requestId };
  const respond = async (job: ReviewRunJob) => {
    const { batch, ...original } = job.selection;
    if ((batch && batch.root !== job.id) || canonicalJson(selection) !== canonicalJson(original))
      return sendJson(response, 409, {
        error: "This request ID already belongs to another review selection.",
      });
    try {
      await client.dispatch(job);
    } catch {
      return sendJson(response, 503, {
        error:
          "Could not confirm the run was queued. Check its status or retry with the same request ID.",
      });
    }
    return sendJson(response, 202, { run: await view(job, true, false) });
  };
  const previous = await jobs.read(key);
  if (previous) return respond(previous);
  const [first, second] = selection.novelJudges;
  const a = validationBenchJudgeFamily(first.model);
  const b = validationBenchJudgeFamily(second.model);
  if (!a || !b || a === b)
    return sendJson(response, 400, {
      error: "Choose one Anthropic Claude model and one OpenAI GPT or Codex model as judges.",
    });
  const ids = [selection.caseId, ...(selection.additionalCaseIds ?? [])];
  if (new Set(ids).size !== ids.length || (ids.length > 1 && selection.maxCostUsd !== undefined))
    return sendJson(response, 400, {
      error: "Select distinct tasks. Cost caps are only available for individual reviews.",
    });
  const states = await store.states();
  const tasks = [];
  for (const caseId of ids) {
    const seed = await store.readCase(caseId);
    if (!seed || seed.repository.toLowerCase() !== repository.toLowerCase())
      return sendJson(response, 404, { error: "Review case not found." });
    try {
      validateValidationBenchRubric(seed);
    } catch {
      return sendJson(response, 409, {
        error:
          "This case has no valid ValidationBench answer key. Generate and approve a new case before running it.",
      });
    }
    const state = states.get(caseId);
    if (state?.state !== "accepted")
      return sendJson(response, 409, {
        error: "Approve the candidate evidence before running this case.",
      });
    tasks.push({
      caseId,
      id: randomUUID(),
      revision: state.revision,
      fingerprint: sha256(canonicalJson(seed)),
    });
  }
  const [head, ...remaining] = tasks;
  if (!head) return sendJson(response, 400, { error: "Select at least one task." });
  const job = await jobs.reserve({
    ...key,
    repository,
    githubRepoId,
    userGithubId,
    selection: remaining.length
      ? { ...selection, batch: { root: key.id, total: ids.length, remaining } }
      : selection,
    revision: head.revision,
    fingerprint: head.fingerprint,
  });
  if (!job)
    return sendJson(response, 409, {
      error:
        "Another review is active, or the request ID is unavailable. Check recent runs before trying again.",
    });
  return respond(job);
}
