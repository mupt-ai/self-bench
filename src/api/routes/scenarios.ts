import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { MAX_DOC_ARCHIVE_BASE64, MAX_DOC_PATHS } from "../../contracts/docs-checks.js";
import { docsDatasetName, isGitHubRepo } from "../../db/repos.js";
import type { User } from "../../db/users.js";
import { saveGenerationRecords } from "../../generation/settings/credentials.js";
import {
  SCENARIO_BODY_LIMIT,
  scenarioCandidateId,
  scenarioRequestSchema,
  scenarioRunId,
  stageScenario,
  startTaskFromScenario,
} from "../../generation/tasks/scenario-start.js";
import { generationProperties, track } from "../../lib/telemetry/posthog.js";
import { consumerScenario } from "../docs-checks.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { connectedRepo } from "./connected-repo.js";
import { requestedGeneration } from "./generation-request.js";
import type { PullRequestRoutesOptions } from "./pull-requests.js";
import { taskItem } from "./tasks.js";

const route =
  /^\/api\/orgs\/([A-Za-z0-9_.-]+)\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/tasks\/(from-scenario|from-docs)$/;

/** Start a task from a description in a custom benchmark. */
export async function scenarioRoute(
  options: PullRequestRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
): Promise<boolean> {
  const match = route.exec(url.pathname);
  if (!match || request.method !== "POST") return false;
  const [, org = "", owner, name] = match;
  if (options.publicUrl && !trustedMutation(request, options.publicUrl, user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required" });
    return true;
  }
  const { users, repos, tasks, artifacts } = options;
  const connected = await connectedRepo({ users, repos }, user, org, `${owner}/${name}`, response);
  if (!connected) return true;
  const { tenant } = connected;
  let repo = connected.repo;
  const docs = match[4] === "from-docs";
  if (docs && (!isGitHubRepo(repo) || !repo.docsCheck)) {
    sendJson(response, 409, { error: "Connect the repository to Documentation Review first." });
    return true;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(
      (await readBody(request, SCENARIO_BODY_LIMIT + (docs ? MAX_DOC_PATHS * 2 : 0))).toString(
        "utf8",
      ),
    );
  } catch {
    sendJson(response, 400, { error: "Send the scenario as JSON." });
    return true;
  }
  if (docs && isGitHubRepo(repo)) {
    try {
      const data = z
        .strictObject({
          description: z.string(),
          title: z.string().optional(),
          difficulty: z.string().optional(),
          paths: z.string().max(MAX_DOC_PATHS),
          archive: z.base64().min(1).max(MAX_DOC_ARCHIVE_BASE64),
          fileCount: z.int().nonnegative(),
          generation: z.record(z.string(), z.unknown()),
        })
        .parse(raw);
      raw = {
        ...consumerScenario(
          repo.fullName,
          data.paths,
          data.description,
          { name: "With Docs", archive: data.archive, fileCount: data.fileCount },
          data,
        ),
        generation: data.generation,
      };
    } catch (error) {
      sendJson(response, 400, {
        error:
          error instanceof z.ZodError ? "Invalid documentation task." : (error as Error).message,
      });
      return true;
    }
    const dataset = docsDatasetName(tenant.id, repo.githubId);
    const target =
      (await repos.find(tenant.id, dataset)) ??
      (await repos.createEval({
        orgId: tenant.id,
        slug: dataset.slice("evals/".length),
        createdBy: user.id,
        docsEval: true,
      })) ??
      (await repos.find(tenant.id, dataset));
    if (!target) {
      sendJson(response, 409, { error: "Cannot open the docs dataset." });
      return true;
    }
    repo = target;
  }
  if (repo.kind !== "eval") {
    sendJson(response, 409, {
      error: "Custom tasks require a custom benchmark. Add a merged PR instead.",
    });
    return true;
  }
  const parsed = scenarioRequestSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    sendJson(response, 400, {
      error: issue ? `${issue.path.join(".") || "scenario"}: ${issue.message}` : "Invalid scenario",
    });
    return true;
  }
  const body = parsed.data;
  const requested = await requestedGeneration(
    options,
    { orgId: tenant.id, repoId: repo.id },
    body.generation,
    user,
  );
  if ("status" in requested) {
    sendJson(response, requested.status, requested.body);
    return true;
  }
  const { generation } = requested;
  const candidateId = scenarioCandidateId(body.title);
  const row = await tasks.reserveStarted({
    repoId: repo.id,
    runId: scenarioRunId(repo.fullName),
    candidateId,
    taskId: candidateId,
    title: body.title,
    difficulty: body.difficulty,
    stage: "authoring",
    startedBy: user.id,
  });
  const staged = await stageScenario({
    artifacts,
    runId: row.runId,
    candidateId,
    title: body.title,
    scenario: body.scenario,
    difficulty: body.difficulty,
    attachments: body.attachments,
    ...(body.greenfield ? { greenfield: true } : {}),
  });
  if (generation && options.vault)
    await saveGenerationRecords(options.vault.records, row.runId, generation, undefined);
  await startTaskFromScenario({
    config: options.config,
    start: options.start,
    repository: repo,
    ...(options.auth.githubUrl ? { githubUrl: options.auth.githubUrl } : {}),
    runId: row.runId,
    ...staged,
    ...(generation ? { generation } : {}),
  });
  track(
    user,
    "scenario task started",
    {
      ...(generation ? generationProperties(generation.settings) : {}),
      start: body.greenfield ? "greenfield" : "workspace",
    },
    tenant,
  );
  sendJson(response, 201, { task: taskItem(row) });
  return true;
}
