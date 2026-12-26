import type { IncomingMessage, ServerResponse } from "node:http";
import type { ArtifactStore } from "../../artifacts/index.js";
import {
  MAX_CANDIDATES_PER_RUN,
  MAX_FOCUS_LENGTH,
} from "../../contracts/config/execution-limits.js";
import type { SelfBenchConfig } from "../../contracts/config/index.js";
import type { BillingStore } from "../../db/billing.js";
import type { LocalGenerationStore } from "../../db/local-generation.js";
import type { RepoStore } from "../../db/repos.js";
import type { RunStore } from "../../db/runs.js";
import type { User, UserStore } from "../../db/users.js";
import type { Vault } from "../../db/vault.js";
import type { BatchStatus } from "../../generation/batches/progress.js";
import {
  type BatchStarter,
  batchSubmissionSchema,
  prepareBatch,
} from "../../generation/batches/start.js";
import { saveGenerationRecords } from "../../generation/settings/credentials.js";
import { generationProperties, track } from "../../lib/telemetry/posthog.js";
import { GitHubOAuthError } from "../../third_party/github/oauth.js";
import type { AuthConfig } from "../auth/config.js";
import { readBody, sendJson } from "../http.js";
import { connectedRepo } from "./connected-repo.js";
import { requestedGeneration } from "./generation-request.js";
import { localGenerationRoute } from "./local-generation.js";

const route =
  /^\/api\/orgs\/([A-Za-z0-9_.-]+)\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/batches(?:\/(batch-[a-z0-9-]+)(?:\/(cancel|local))?)?$/;
export interface BatchRoutesOptions {
  config: SelfBenchConfig;
  auth: Pick<AuthConfig, "githubApiUrl"> & Partial<Pick<AuthConfig, "githubUrl">>;
  users: UserStore;
  repos: RepoStore;
  runs: RunStore;
  artifacts: ArtifactStore;
  start: BatchStarter;
  status: (runId: string) => Promise<BatchStatus>;
  cancel: (runId: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  vault?: Vault;
  billing?: BillingStore;
  local?: LocalGenerationStore;
  allowLocal?: boolean;
}
export interface BatchRoutes {
  handle(
    request: IncomingMessage,
    url: URL,
    response: ServerResponse,
    user: User,
  ): Promise<boolean>;
}

export function createBatchRoutes(options: BatchRoutesOptions): BatchRoutes {
  const { users, repos, runs } = options;
  return {
    async handle(request, url, response, user) {
      const match = route.exec(url.pathname);
      if (!match?.[1] || !match[2] || !match[3]) return false;
      const connected = await connectedRepo(
        { users, repos },
        user,
        match[1],
        `${match[2]}/${match[3]}`,
        response,
      );
      if (!connected) return true;
      const { tenant, repo } = connected;
      const runId = match[4];
      const localScope = runId
        ? { runId, orgId: tenant.id, repoId: repo.id, owner: user.id }
        : undefined;
      if (localScope && match[5] === "local") {
        await localGenerationRoute(
          options.allowLocal ? options.local : undefined,
          localScope,
          request,
          response,
          user,
        );
        return true;
      }
      if (!runId && request.method === "POST" && repo.kind === "eval") {
        sendJson(response, 409, { error: "An eval has no pull requests to batch." });
        return true;
      }
      if (!runId && request.method === "POST") {
        const raw = (await readBody(request, 16 * 1024)).toString("utf8");
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch (error) {
          if (error instanceof SyntaxError) {
            sendJson(response, 400, { error: "invalid batch request" });
            return true;
          }
          throw error;
        }
        const parsed = batchSubmissionSchema.safeParse(body);
        if (!parsed.success) {
          const invalid = (field: string) =>
            parsed.error.issues.some((issue) => issue.path[0] === field);
          sendJson(response, 400, {
            error: invalid("generation")
              ? "Choose valid generation models, reasoning, sandbox, and credentials."
              : invalid("focus")
                ? `Focus must be 1–${MAX_FOCUS_LENGTH} characters.`
                : invalid("unit")
                  ? "Unit must be pull_request or feature."
                  : `Request 1–${MAX_CANDIDATES_PER_RUN} candidates total using nonnegative whole counts for easy, medium and hard.`,
          });
          return true;
        }
        const local = parsed.data.generation?.modelAccess === "local";
        if (
          local &&
          (!options.local || !options.allowLocal || user.apiKey || parsed.data.unit === "feature")
        ) {
          sendJson(response, 400, {
            error:
              "Run on My Mac is only available in the browser for pull request batches on enabled deployments.",
          });
          return true;
        }
        const requested = await requestedGeneration(
          options,
          { orgId: tenant.id, repoId: repo.id },
          parsed.data.generation,
          local ? user.id : undefined,
        );
        if ("status" in requested) {
          sendJson(response, requested.status, requested.body);
          return true;
        }
        const { generation } = requested;
        const token = await users.gitHubToken(user.githubId);
        if (!token) throw new GitHubOAuthError("no GitHub token stored for this user", 401);
        const input = await prepareBatch({
          ...options,
          candidateCounts: parsed.data.candidateCounts,
          ...(parsed.data.focus ? { focus: parsed.data.focus } : {}),
          ...(parsed.data.unit ? { unit: parsed.data.unit } : {}),
          ...(generation ? { generation } : {}),
          repo,
          token,
          githubApiUrl: options.auth.githubApiUrl,
          ...(options.auth.githubUrl ? { githubUrl: options.auth.githubUrl } : {}),
        });
        // Persist ownership BEFORE starting paid work. A failed/ambiguous start remains visible
        // and recoverable under this repo rather than leaving an unowned running workflow.
        // The batch workflow's preparation reads the submitter's token from the vault.
        if (generation && options.vault)
          await saveGenerationRecords(options.vault.records, input.runId, generation, token);
        const run = await runs.attachRun(repo.id, input.runId, user.id);
        if (local)
          await options.local?.register({
            runId: input.runId,
            repoId: repo.id,
            orgId: tenant.id,
            owner: user.id,
          });
        try {
          await options.start(input);
        } catch {
          sendJson(response, 503, {
            runId: input.runId,
            error: "Batch start could not be confirmed. Check this batch before starting another.",
          });
          return true;
        }
        const counts = parsed.data.candidateCounts;
        track(
          user,
          "batch started",
          {
            candidates: counts.easy + counts.medium + counts.hard,
            focused: parsed.data.focus !== undefined,
            unit: parsed.data.unit ?? "pull_request",
            ...(generation ? generationProperties(generation.settings) : {}),
          },
          tenant,
        );
        sendJson(response, 202, { run, runId: input.runId });
        return true;
      }
      const attached = (await runs.runsFor(repo.id)).filter((run) =>
        run.runId.startsWith("batch-"),
      );
      if (!runId && request.method === "GET") {
        sendJson(response, 200, { batches: attached });
        return true;
      }
      if (!runId || !attached.some((run) => run.runId === runId)) {
        sendJson(response, 404, { error: "batch not found in this repository" });
        return true;
      }
      if (match[5] === "cancel" && request.method === "POST") {
        const owner = await options.local?.owner(runId, repo.id);
        if (owner !== undefined) {
          if (owner !== user.id || user.apiKey || !localScope) {
            sendJson(response, 403, {
              error: "Only the batch owner can revoke this local batch in the browser.",
            });
            return true;
          }
          await options.local?.revoke(localScope);
        }
        await options.cancel(runId);
        sendJson(response, 202, { runId, cancellationRequested: true });
        return true;
      }
      if (!match[5] && request.method === "GET") {
        const status = await options.status(runId);
        const owner = await options.local?.owner(runId, repo.id);
        sendJson(response, 200, {
          ...status,
          ...(owner === undefined ? {} : { local: { owner: owner === user.id && !user.apiKey } }),
        });
        return true;
      }
      return false;
    },
  };
}
