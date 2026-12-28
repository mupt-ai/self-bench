import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { BATCH_RPC_CONCURRENCY } from "../../contracts/config/execution-limits.js";
import { canRelease } from "../../contracts/config/release.js";
import {
  customEvals,
  EVAL_OWNER,
  type EvalPurpose,
  evalSlug,
  isEvalName,
  MAX_EVAL_NAME_LENGTH,
} from "../../contracts/evals.js";
import { isRepoList, onList, REPO_LISTS, type RepoListFlags } from "../../contracts/repo-lists.js";
import { runningJobs } from "../../db/activity.js";
import type { Database } from "../../db/client.js";
import {
  type ConnectedRepo,
  docsDatasetName,
  isGitHubRepo,
  type RepoStore,
} from "../../db/repos.js";
import type { User, UserStore } from "../../db/users.js";
import { track } from "../../lib/telemetry/posthog.js";
import { settleWithLimit } from "../../lib/util.js";
import { GitHubOAuthError } from "../../third_party/github/oauth.js";
import type { AuthConfig } from "../auth/config.js";
import { tenantFor } from "../auth/tenant.js";
import { readBody, sendJson } from "../http.js";
import { lookupRepo } from "./github-repos.js";

const ORG = "([A-Za-z0-9_.-]+)";
const REPO = "([A-Za-z0-9_.-]+)";
const activityRoute = new RegExp(`^/api/orgs/${ORG}/activity$`);
const listRoute = new RegExp(`^/api/orgs/${ORG}/repos$`);
const evalsRoute = new RegExp(`^/api/orgs/${ORG}/evals$`);
const evalSchema = z.strictObject({ name: z.string().trim().min(1).max(MAX_EVAL_NAME_LENGTH) });
const itemRoute = new RegExp(`^/api/orgs/${ORG}/repos/${REPO}/${REPO}$`);
const settingsSchema = z
  .strictObject({
    continuous: z.boolean().optional(),
  })
  .refine((settings) => Object.keys(settings).length > 0);

export interface ConnectedRepoRoutesOptions {
  readonly config: Pick<AuthConfig, "githubApiUrl">;
  readonly db: Database;
  readonly batches: { isRunning(id: string, createdAt: string): Promise<boolean> };
  readonly users: UserStore;
  readonly repos: RepoStore;
  readonly fetchImpl?: typeof fetch;
}

export interface ConnectedRepoRoutes {
  /** Answers /api/orgs/:org/repos for a signed-in user. True when the response has been sent. */
  handle(
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    user: User,
  ): Promise<boolean>;
}

export function createConnectedRepoRoutes(
  options: ConnectedRepoRoutesOptions,
): ConnectedRepoRoutes {
  const { config, users, repos } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const publicRepo = (repo: ConnectedRepo) => repoResponse(repo, config.githubApiUrl);

  return {
    async handle(request, url, response, user) {
      const list = listRoute.exec(url.pathname);
      const item = itemRoute.exec(url.pathname);
      const evals = evalsRoute.exec(url.pathname);
      const activity = request.method === "GET" ? activityRoute.exec(url.pathname) : null;
      const orgLogin = activity?.[1] ?? list?.[1] ?? item?.[1] ?? evals?.[1];
      if (!orgLogin) return false;
      const tenant = await tenantFor(users, user, orgLogin);
      if (!tenant) {
        sendJson(response, 404, { error: "unknown organization" });
        return true;
      }
      if (activity) {
        response.setHeader("Cache-Control", "private, no-store");
        const jobs = await runningJobs(options.db, tenant.id, user.id, canRelease(tenant));
        // Terminated workflows leave their last unfinished phase in the batch record.
        const live = await settleWithLimit(
          jobs,
          BATCH_RPC_CONCURRENCY,
          async (job) =>
            job.kind !== "generation" || options.batches.isRunning(job.id, job.createdAt),
        );
        const verified = jobs.filter((_, i) => live[i]?.status === "fulfilled" && live[i].value);
        sendJson(response, 200, {
          jobs: verified,
          incomplete: live.some((result) => result.status === "rejected"),
        });
        return true;
      }
      if ((list || evals) && request.method === "GET") {
        const connected = (await repos.list(tenant.id)).map(publicRepo);
        sendJson(response, 200, {
          repos: evals ? customEvals(connected) : connected,
        });
        return true;
      }
      if (evals && request.method === "POST") {
        const body = evalSchema.safeParse(
          JSON.parse((await readBody(request, 64 * 1024)).toString("utf8") || "{}"),
        );
        const slug = body.success ? evalSlug(body.data.name) : "";
        if (!slug) {
          sendJson(response, 400, {
            error: `Name the eval: up to ${MAX_EVAL_NAME_LENGTH} characters, with a letter or digit.`,
          });
          return true;
        }
        // Web and CLI docs check flows use this same creation route. Match a source's exact
        // dataset name, not a prefix that can also belong to an authored benchmark.
        const docsEval =
          slug.startsWith("docs-") &&
          (await repos.list(tenant.id)).some(
            (source) =>
              source.docsCheck &&
              isGitHubRepo(source) &&
              docsDatasetName(tenant.id, source.githubId) === `${EVAL_OWNER}/${slug}`,
          );
        const repo = await repos.createEval({
          orgId: tenant.id,
          slug,
          createdBy: user.id,
          docsEval,
        });
        if (!repo) {
          sendJson(response, 409, { error: `This workspace already has an eval named ${slug}.` });
          return true;
        }
        track(user, "eval created", {}, tenant);
        sendJson(response, 201, { repo: publicRepo(repo) });
        return true;
      }
      if (list && request.method === "POST") {
        const body = JSON.parse((await readBody(request, 64 * 1024)).toString("utf8") || "{}") as {
          fullName?: unknown;
          list?: unknown;
        };
        const fullName = typeof body.fullName === "string" ? body.fullName.trim() : "";
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) {
          sendJson(response, 400, { error: "fullName must be owner/name" });
          return true;
        }
        const list = body.list ?? "pr-benchmarks";
        if (!isRepoList(list)) {
          sendJson(response, 400, { error: listError });
          return true;
        }
        if (isEvalName(fullName)) {
          sendJson(response, 400, { error: `${EVAL_OWNER} is reserved for evals` });
          return true;
        }
        const token = await users.gitHubToken(user.githubId);
        if (!token) throw new GitHubOAuthError("no GitHub token stored for this user", 401);
        const found = await lookupRepo(config, token, fullName, fetchImpl);
        if (!found) {
          sendJson(response, 404, { error: "repository not found or not readable" });
          return true;
        }
        // GitHub's own name decides, since the request may differ in case or follow a rename.
        if (isEvalName(found.fullName)) {
          sendJson(response, 400, { error: `${EVAL_OWNER} is reserved for evals` });
          return true;
        }
        // A shared workspace may connect anything public, but only private repositories owned
        // by a GitHub organization connected to it.
        const owner = (found.fullName.split("/")[0] ?? "").toLowerCase();
        if (
          tenant.kind === "org" &&
          found.private &&
          !tenant.github.some((account) => account.login.toLowerCase() === owner)
        ) {
          sendJson(response, 400, {
            error: `private repository is not owned by a GitHub organization connected to ${tenant.login}`,
          });
          return true;
        }
        // Each list is joined on its own: a repository on Documentation Review is not on Code Generation
        // or Code Review until it is connected there too.
        const existing = await repos.find(tenant.id, found.fullName);
        const listed = existing && onList(existing, list);
        const repo = listed
          ? existing
          : await repos.connect({
              orgId: tenant.id,
              githubId: found.githubId,
              fullName: found.fullName,
              defaultBranch: found.defaultBranch,
              private: found.private,
              connectedBy: user.id,
              list,
            });
        if (!listed)
          track(
            user,
            "repo connected",
            // A private repository's name stays out of analytics.
            { list, private: repo.private, ...(repo.private ? {} : { repo: repo.fullName }) },
            tenant,
          );
        sendJson(response, listed ? 200 : 201, { repo: publicRepo(repo) });
        return true;
      }
      if (item?.[2] && item[3] && request.method === "GET") {
        const repo = await repos.find(tenant.id, `${item[2]}/${item[3]}`);
        if (!repo) {
          sendJson(response, 404, { error: "not connected" });
          return true;
        }
        sendJson(response, 200, { repo: publicRepo(repo) });
        return true;
      }
      if (item?.[2] && item[3] && request.method === "PATCH") {
        const settings = settingsSchema.safeParse(
          JSON.parse((await readBody(request, 64 * 1024)).toString("utf8") || "{}"),
        );
        if (!settings.success) {
          sendJson(response, 400, {
            error: "Set continuous (true or false)",
          });
          return true;
        }
        const repo = await repos.update(tenant.id, `${item[2]}/${item[3]}`, settings.data);
        if (!repo) {
          sendJson(response, 404, { error: "not connected" });
          return true;
        }
        sendJson(response, 200, { repo: publicRepo(repo) });
        return true;
      }
      if (item?.[2] && item[3] && request.method === "DELETE") {
        const list = url.searchParams.get("list") ?? "pr-benchmarks";
        if (!isRepoList(list)) {
          sendJson(response, 400, { error: listError });
          return true;
        }
        const removed = await repos.disconnect(tenant.id, `${item[2]}/${item[3]}`, list);
        sendJson(
          response,
          removed ? 200 : 404,
          removed ? { ok: true } : { error: "not connected" },
        );
        return true;
      }
      return false;
    },
  };
}

const listError = `list must be one of ${REPO_LISTS.join(", ")}`;

/** The browser-facing shape of a connected repo. */
function repoResponse(
  repo: ConnectedRepo,
  githubApiUrl: string,
): RepoListFlags & {
  kind: ConnectedRepo["kind"];
  evalPurpose?: EvalPurpose;
  fullName: string;
  defaultBranch: string;
  private: boolean;
  continuous: boolean;
  docsDataset?: string;
  docsGithubId?: number;
  docsGithubApiUrl?: string;
  connectedBy: string;
  connectedAt: string;
} {
  return {
    kind: repo.kind,
    ...(repo.evalPurpose && { evalPurpose: repo.evalPurpose }),
    fullName: repo.fullName,
    defaultBranch: repo.defaultBranch,
    private: repo.private,
    continuous: repo.continuous,
    prBenchmark: repo.prBenchmark,
    docsCheck: repo.docsCheck,
    codeReview: repo.codeReview,
    // Stable across renames and reconnects. A workspace scenario never clones the source repo.
    ...(repo.docsCheck && repo.kind === "github" && repo.githubId !== null
      ? {
          docsGithubId: repo.githubId,
          docsGithubApiUrl: githubApiUrl,
          docsDataset: docsDatasetName(repo.orgId, repo.githubId),
        }
      : {}),
    connectedBy: repo.connectedBy.login,
    connectedAt: repo.connectedAt,
  };
}
