import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  docsPaths,
  MAX_DOC_FILES,
  MAX_DOC_PATHS,
  selectionLabel,
} from "../../contracts/docs-checks.js";
import { editedIdeas } from "../../contracts/docs-suggestions.js";
import { isGitHubRepo } from "../../db/repos.js";
import type { User } from "../../db/users.js";
import { failed, type Job, jobPath, present, readJob } from "../../generation/suggestions/store.js";
import { HttpError } from "../../lib/http-error.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { connectedRepo } from "./connected-repo.js";
import { reviewDrafts } from "./docs-drafts.js";
import { requestedGeneration } from "./generation-request.js";
import type { PullRequestRoutesOptions } from "./pull-requests.js";

const create = z.strictObject({
  id: z.uuid(),
  paths: z.string().max(MAX_DOC_PATHS),
  fileCount: z.int().positive().max(MAX_DOC_FILES).optional(),
  archive: z
    .base64()
    .min(4)
    .max(24 * 1024 * 1024)
    .optional(),
  generation: z.object({}).passthrough(),
});
const version = z.int().positive();
const update = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("retry"), version }),
  z.strictObject({ action: z.literal("save"), version, suggestions: editedIdeas }),
  z.strictObject({
    action: z.literal("generate"),
    version,
    suggestions: editedIdeas,
    pick: z.array(z.int().positive()).min(1).max(5),
  }),
]);

// CLI uploads its snapshot. Web jobs resolve paths in the background. No GitHub credential is stored
// with a job, sent to Temporal or passed into the suggestion sandbox.
export async function docsSuggestionsRoute(
  options: PullRequestRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match =
    /^\/api\/orgs\/([\w.-]+)\/repos\/([\w.-]+\/[\w.-]+)\/docs-suggestions(?:\/([\w-]+))?$/.exec(
      url.pathname,
    );
  if (!match?.[1] || !match[2] || (request.method !== "GET" && request.method !== "POST"))
    return false;
  const get = request.method === "GET";
  const id = match[3];
  response.setHeader("cache-control", "no-store");
  try {
    if (!get && options.publicUrl && !trustedMutation(request, options.publicUrl, user))
      throw new HttpError(403, "Same-origin JSON request required");
    const connected = await connectedRepo(options, user, match[1], match[2], response);
    if (!connected) return true;
    const { tenant, repo } = connected;
    if (!isGitHubRepo(repo) || !repo.docsCheck)
      throw new HttpError(409, "Connect the repository to Documentation Review first.");
    const { vault, suggestions } = options;
    if (!vault || !suggestions) {
      if (get && !id) {
        sendJson(response, 200, { jobs: [] });
        return true;
      }
      throw new HttpError(503, "Task suggestions are unavailable on this deployment.");
    }
    const { records } = vault;
    const scope = { orgId: tenant.id, repoId: repo.id };
    if (get && !id) {
      const ids = await suggestions.list(tenant.id, repo.id);
      const summary = async (id: string) => {
        const { job } = await readJob(records, { ...scope, id });
        return {
          id,
          fileCount: job.fileCount,
          paths: selectionLabel(job.paths),
          createdAt: job.createdAt,
          status: job.status,
          taskRuns: job.submitted.flatMap((n) => job.runs[n] ?? []),
          count: job.suggestions.length - job.submitted.length,
        };
      };
      const jobs = [];
      for (let offset = 0; offset < ids.length; offset += 8)
        jobs.push(...(await Promise.all(ids.slice(offset, offset + 8).map(summary))));
      sendJson(response, 200, { jobs: jobs.sort((a, b) => b.createdAt - a.createdAt) });
      return true;
    }
    const body = get
      ? undefined
      : JSON.parse((await readBody(request, 26 * 1024 * 1024)).toString("utf8"));
    const input = id ? undefined : create.parse(body);
    if (input && Boolean(input.archive) !== Boolean(input.fileCount))
      throw new HttpError(400, "Upload a complete docs snapshot.");
    if (input && !input.archive && user.apiKey)
      throw new HttpError(403, "CLI jobs must upload documentation.");
    const key = { ...scope, id: z.uuid().parse(id ?? input?.id) };
    const path = jobPath(key);
    let previous: Job | undefined;
    let revision = 0;
    if (id || (await records.read(path))) {
      const { job, version } = await readJob(records, key);
      if (get || !id) {
        sendJson(response, 200, present(job, version));
        return true;
      }
      const change = update.parse(body);
      if (change.version !== version)
        throw new HttpError(409, "This job changed. Reopen it to review the latest version.");
      if (change.action !== "retry") {
        const result = await reviewDrafts(
          options,
          user,
          repo,
          key,
          job,
          version,
          change.suggestions,
          change.action === "generate" ? change.pick : [],
        );
        sendJson(response, 200, result);
        return true;
      }
      if (job.status !== "failed") throw new HttpError(409, "Only failed jobs can be retried.");
      if (
        job.generation.subscriptionUserId !== undefined &&
        job.generation.subscriptionUserId !== user.id
      )
        throw new HttpError(403, "Only the owner of this private subscription can retry this job.");
      // Never let a CLI key or a different member trigger an OAuth fetch as the original user.
      if (
        job.browserUser &&
        (user.apiKey || job.browserUser !== user.githubId) &&
        !(await records.read(job.source))
      )
        throw new HttpError(
          403,
          "Sign in as the original requester to retry reading GitHub, or create a new job.",
        );
      previous = job;
      revision = version;
    }
    const requested = await requestedGeneration(
      options,
      scope,
      input?.generation ?? previous?.generation.settings,
      user,
    );
    if ("status" in requested) {
      sendJson(response, requested.status, requested.body);
      return true;
    }
    const generation = requested.generation;
    const author = generation?.routes?.author;
    if (!generation || !author || author.provider === "dari-link")
      throw new HttpError(
        400,
        "Choose a managed model, model API key, or Codex subscription for suggestions.",
      );
    const runId = `suggest-${randomUUID()}`;
    const source = previous?.source ?? `organizations/${tenant.id}/docs-sources/${runId}`;
    let paths = input?.paths ?? previous?.paths ?? "";
    try {
      paths = docsPaths(paths).join(",");
    } catch {
      throw new HttpError(400, "Select valid documentation paths.");
    }
    const job: Job = {
      id: key.id,
      repo: repo.fullName,
      paths,
      generation,
      fileCount: input?.fileCount ?? previous?.fileCount ?? 0,
      model: generation.settings.authorModel,
      sandbox: generation.settings.sandbox,
      runId,
      source,
      ...(input && !input.archive
        ? { browserUser: user.githubId }
        : previous?.browserUser
          ? { browserUser: previous.browserUser }
          : {}),
      deadline: Date.now() + 31 * 60000,
      createdAt: previous?.createdAt ?? Date.now(),
      status: "queued",
      suggestions: [],
      pending: [],
      submitted: [],
      runs: {},
      submittingUntil: 0,
    };
    if (input?.archive)
      await records.write(source, { archive: input.archive, fileCount: input.fileCount }, 0);
    try {
      await records.write(path, job, revision);
    } catch (error) {
      if (input?.archive && error instanceof HttpError && error.status === 409)
        await records.destroy(source);
      throw error;
    }
    try {
      await suggestions.start({ ...key, runId });
    } catch {
      // A lost start response can race the worker claiming the same version.
      await records
        .write(path, failed(job, "Could not queue the sandbox. Retry this job."), revision + 1)
        .catch(() => {});
      const saved = await readJob(records, key);
      sendJson(response, 202, present(saved.job, saved.version));
      return true;
    }
    sendJson(response, 202, present(job, revision + 1));
  } catch (error) {
    if (error instanceof HttpError) sendJson(response, error.status, { error: error.message });
    else if (error instanceof SyntaxError || error instanceof z.ZodError)
      sendJson(response, 400, { error: "Invalid docs selection, job ID or task details." });
    else throw error;
  }
  return true;
}
