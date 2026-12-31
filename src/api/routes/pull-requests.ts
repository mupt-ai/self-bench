import type { IncomingMessage, ServerResponse } from "node:http";
import type { ArtifactStore } from "../../artifacts/index.js";
import type { reviewRunClient } from "../../code-review/run/client.js";
import type { SelfBenchConfig } from "../../contracts/config/index.js";
import { managedOffer } from "../../contracts/config/managed.js";
import { HOSTED_EXECUTION_BACKENDS } from "../../contracts/config/providers.js";
import { mayUseSubscriptions } from "../../db/api-keys.js";
import type { BillingStore } from "../../db/billing.js";
import type { RepoStore } from "../../db/repos.js";
import type { ReviewRunJobs } from "../../db/review-run-jobs.js";
import type { TaskStore } from "../../db/tasks.js";
import type { User, UserStore } from "../../db/users.js";
import type { Vault } from "../../db/vault.js";
import { evaluationCatalog } from "../../gateway/catalog.js";
import { linkedCatalogModels } from "../../gateway/link-routes.js";
import type { SelfBenchGatewayDeps } from "../../gateway/platform.js";
import { accounts, embedded } from "../../gateway/subscriptions/accounts.js";
import type { reviewBatchClient } from "../../generation/review/client.js";
import { saveGenerationRecords } from "../../generation/settings/credentials.js";
import type { suggestionClient } from "../../generation/suggestions/client.js";
import {
  startTaskFromPullRequest,
  taskRunId,
  type WorkflowStarter,
} from "../../generation/tasks/start.js";
import type { TaskWorkflows } from "../../generation/tasks/workflow-client.js";
import { generationProperties, track } from "../../lib/telemetry/posthog.js";
import { offeredSandboxes } from "../../sandbox/local-docker.js";
import { GitHubOAuthError } from "../../third_party/github/oauth.js";
import {
  candidateFromPullRequest,
  PullRequestError,
  parsePullRequestRef,
} from "../../third_party/github/pr-candidate.js";
import { listMergedPullRequests, MAX_PR_PAGE } from "../../third_party/github/pull-requests.js";
import type { AuthConfig } from "../auth/config.js";
import { readBody, sendJson } from "../http.js";
import { codeReviewRoute } from "./code-review.js";
import { codeReviewCountsRoute } from "./code-review-counts.js";
import { connectedRepo } from "./connected-repo.js";
import { docsComparisonRoute } from "./docs-comparison.js";
import { docsSnapshotsRoute } from "./docs-snapshots.js";
import { docsSuggestionsRoute } from "./docs-suggestions.js";
import { environmentsRoute } from "./environments.js";
import { requestedGeneration } from "./generation-request.js";
import { reviewBatchRoute } from "./review-datasets.js";
import { scenarioRoute } from "./scenarios.js";
import { taskDraftRoute } from "./task-draft.js";
import { taskFeedbackRoute } from "./task-feedback.js";
import { taskSteeringRoute } from "./task-steering.js";
import { taskItem } from "./tasks.js";

const route =
  /^\/api\/orgs\/([A-Za-z0-9_.-]+)\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(tasks\/from-pr|pull-requests|generation-options)$/;

export interface PullRequestRoutesOptions {
  readonly config: SelfBenchConfig;
  readonly auth: Pick<AuthConfig, "githubApiUrl"> & Partial<Pick<AuthConfig, "githubUrl">>;
  readonly users: UserStore;
  readonly repos: RepoStore;
  readonly tasks: TaskStore;
  readonly artifacts: ArtifactStore;
  readonly start: WorkflowStarter;
  readonly fetchImpl?: typeof fetch;
  readonly vault?: Vault;
  readonly reviewRunArchive?: Pick<ReviewRunJobs, "recentResults">;
  readonly reviewRuns?: ReturnType<typeof reviewRunClient>;
  readonly reviewGateway?: SelfBenchGatewayDeps;
  readonly billing?: BillingStore;
  readonly reviewBatches?: ReturnType<typeof reviewBatchClient>;
  readonly suggestions?: ReturnType<typeof suggestionClient>;
  /** Where set, a browser's feedback must come from this origin (trustedMutation). */
  readonly publicUrl?: string;
  /** Cancels a variant's check; without it, cancelling one answers that it is unavailable. */
  readonly workflows?: TaskWorkflows;
}

export interface PullRequestRoutes {
  handle(
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    user: User,
  ): Promise<boolean>;
}

/**
 * POST …/tasks/from-pr {pr}: one merged PR becomes one task, built by its own workflow. POST
 * …/tasks/from-scenario does the same for a described scenario (scenarios.ts), POST
 * …/tasks/<run>/<task>/feedback revises a task the same way (task-feedback.ts), …/environments
 * builds every approved task with only its files changed (environments.ts), and GET
 * …/tasks/<run>/<task>/draft downloads the files a revision would start from (task-draft.ts), and
 * …/tasks/<run>/<task>/steering sends notes to a task still being generated (task-steering.ts).
 */
export function createPullRequestRoutes(options: PullRequestRoutesOptions): PullRequestRoutes {
  const { config, auth, users, repos, tasks, artifacts, start } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    async handle(request, url, response, user) {
      if (await reviewBatchRoute(options, request, url, response, user)) return true;
      if (await codeReviewCountsRoute(options, request, url, response, user)) return true;
      if (await codeReviewRoute(options, request, url, response, user)) return true;
      if (await docsSuggestionsRoute(options, request, url, response, user)) return true;
      if (await docsComparisonRoute({ ...options, fetchImpl }, request, url, response, user))
        return true;
      if (await docsSnapshotsRoute(options, request, url, response, user)) return true;
      if (await taskFeedbackRoute({ ...options, fetchImpl }, request, url, response, user))
        return true;
      if (await environmentsRoute({ ...options, fetchImpl }, request, url, response, user))
        return true;
      if (await scenarioRoute(options, request, url, response, user)) return true;
      if (await taskDraftRoute(options, request, url, response, user)) return true;
      if (await taskSteeringRoute(options, request, url, response, user)) return true;
      const match = route.exec(url.pathname);
      if (!match?.[1] || !match[2] || !match[3]) return false;
      const listing = match[4] === "pull-requests";
      const configuring = match[4] === "generation-options";
      if (request.method !== (listing || configuring ? "GET" : "POST")) return false;
      const connected = await connectedRepo(
        { users, repos },
        user,
        match[1],
        `${match[2]}/${match[3]}`,
        response,
      );
      if (!connected) return true;
      const { tenant, repo } = connected;
      // An eval has no GitHub repository, so no pull requests; it still has generation options.
      if (!configuring && repo.kind === "eval") {
        sendJson(response, 409, {
          error: "An eval has no pull requests; add workspace custom tasks.",
        });
        return true;
      }
      if (listing) {
        const rawPage = url.searchParams.get("page") ?? "1";
        const page = Number(rawPage);
        if (!/^\d+$/.test(rawPage) || !Number.isInteger(page) || page < 1 || page > MAX_PR_PAGE) {
          sendJson(response, 400, { error: "invalid pull request page" });
          return true;
        }
        const token = await users.gitHubToken(user.githubId);
        if (!token) throw new GitHubOAuthError("no GitHub token stored for this user", 401);
        const result = await listMergedPullRequests(auth, token, repo.fullName, page, fetchImpl);
        sendJson(response, 200, result);
        return true;
      }
      if (configuring && url.searchParams.get("availability") === "true") {
        sendJson(response, 200, { available: !!options.vault });
        return true;
      }
      if (configuring) {
        const billing = options.billing
          ? await options.billing.status(tenant.id)
          : { configured: false, eligible: true, status: "disabled", cancelAtPeriodEnd: false };
        const sharedCredentials = options.vault
          ? await options.vault.credentials.list(tenant.id)
          : [];
        const privateAccounts =
          options.vault?.memberRecords && embedded(process.env) && mayUseSubscriptions(user)
            ? await accounts(options.vault, { orgId: tenant.id, userId: user.id }).list()
            : [];
        const codexAccounts = privateAccounts.filter(
          (account) => account.subscription === "openai_codex",
        );
        const credentials = [...sharedCredentials, ...codexAccounts];
        const baseModels = evaluationCatalog();
        const models = [...baseModels, ...linkedCatalogModels(baseModels, codexAccounts)];
        const vercelImage =
          options.config.execution.kind === "vercel"
            ? options.config.execution.image
            : process.env.SELFBENCH_VERCEL_IMAGE?.trim();
        sendJson(response, 200, {
          models,
          sandboxes: offeredSandboxes(HOSTED_EXECUTION_BACKENDS),
          ...(vercelImage ? { vercelImage } : {}),
          credentials,
          available: !!options.vault,
          managed: managedOffer(),
          billing: { ...billing, canManage: tenant.role === "admin" },
        });
        return true;
      }
      const body = JSON.parse((await readBody(request, 16 * 1024)).toString("utf8") || "{}") as {
        pr?: unknown;
        generation?: unknown;
      };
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
      const number = parsePullRequestRef(String(body.pr ?? ""), repo.fullName, auth.githubUrl);
      if (!number) {
        sendJson(response, 400, {
          error: "pr must be a number or a pull request URL of this repository",
        });
        return true;
      }
      const token = await users.gitHubToken(user.githubId);
      if (!token) throw new GitHubOAuthError("no GitHub token stored for this user", 401);
      let pullRequest: Awaited<ReturnType<typeof candidateFromPullRequest>>;
      try {
        pullRequest = await candidateFromPullRequest(auth, token, repo.fullName, number, fetchImpl);
      } catch (error) {
        if (!(error instanceof PullRequestError)) throw error;
        sendJson(response, error.status, { error: error.message });
        return true;
      }
      const runId = taskRunId(repo.fullName, number, 1);
      const row = await tasks.reserveStarted({
        repoId: repo.id,
        runId,
        candidateId: pullRequest.candidate.candidateId,
        taskId: pullRequest.candidate.candidateId,
        sourcePr: number,
        sourceUrl: pullRequest.candidate.sourceUrl,
        baseCommit: pullRequest.candidate.baseCommit,
        difficulty: pullRequest.candidate.difficulty,
        stage: "authoring",
        startedBy: user.id,
      });
      await startTaskFromPullRequest({
        config,
        artifacts,
        start: async (workflowId, input) => {
          if (generation && options.vault)
            await saveGenerationRecords(options.vault.records, row.runId, generation, token);
          await start(workflowId, input);
        },
        repository: repo,
        ...(auth.githubUrl ? { githubUrl: auth.githubUrl } : {}),
        pullRequest,
        attempt: 1,
        runId: row.runId,
        ...(generation ? { generation } : {}),
      });
      track(
        user,
        "pull request task started",
        generation ? generationProperties(generation.settings) : {},
        tenant,
      );
      sendJson(response, 201, { task: taskItem(row) });
      return true;
    },
  };
}
