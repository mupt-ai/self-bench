import { createServer } from "node:http";
import { Client } from "@temporalio/client";
import { createArtifactStore } from "../artifacts/index.js";
import { buildCommit } from "../contracts/config/build-metadata.js";
import type { SelfBenchConfig } from "../contracts/config/index.js";
import { apiKeyDenies } from "../db/api-keys.js";
import { openDatabase } from "../db/client.js";
import { createRegistryGrantStore } from "../db/registry-grants.js";
import { createRepoStore } from "../db/repos.js";
import { createReviewRunJobs } from "../db/review-run-jobs.js";
import { gatewayRoute } from "../gateway/mount.js";
import { createGenerationBatches, RunNotFoundError } from "../generation/batches/service.js";
import { createOciRegistryClient } from "../registry/index.js";
import { connectTemporalClient } from "../temporal/connection.js";
import type { AuthConfig } from "./auth/config.js";
import { sendExpiredSession } from "./auth/session-expired.js";
import {
  abortStartedResponse,
  authorized,
  bearerMatches,
  isReviewAssetPath,
  isSitePage,
  requireTrustedMutation,
  sendApiError,
  sendJson,
  sendReviewAsset,
} from "./http.js";
import { sendIdentityError } from "./routes/auth.js";
import { STRIPE_WEBHOOK_PATH } from "./routes/billing.js";
import { stageBrowserDocs } from "./routes/docs-source.js";
import { taskImageRegistry } from "./routes/registry.js";
import { handleRegistryGrantRoute } from "./routes/registry-grants.js";
import { reviewDataset } from "./routes/review-dataset.js";
import { reviewRunWorkerAccess } from "./routes/review-run-access.js";
import { handleRunArtifactRoute } from "./routes/run-artifacts.js";
import { handleRunRoute } from "./routes/runs.js";
import { handleSandboxRoute } from "./routes/sandbox.js";
import { handleSnapshotRoute } from "./routes/snapshots.js";
import { openSite } from "./site.js";
import { telemetryMetaTag } from "./telemetry-meta.js";

export interface ApiOptions {
  /** When set, the API also serves the selfbench.dev site: GitHub sign-in and session cookies. */
  readonly auth?: AuthConfig;
}

export async function startApi(
  config: SelfBenchConfig,
  options: ApiOptions = {},
): Promise<() => Promise<void>> {
  const secret = config.sandboxCallback?.secret;
  if (!secret) throw new Error("SELFBENCH_SANDBOX_SECRET is required: sandbox jobs report here");
  const connection = await connectTemporalClient(config.temporal);
  const client = new Client({ connection, namespace: config.temporal.namespace });
  const artifacts = createArtifactStore(config.artifact);
  // Telemetry config for both sites' pages; empty unless keys are set.
  const head = telemetryMetaTag();
  const site = options.auth
    ? await openSite(options.auth, config, client, artifacts, head, secret)
    : undefined;
  const localDatabase =
    !site && process.env.SELFBENCH_DATABASE_URL
      ? await openDatabase(process.env.SELFBENCH_DATABASE_URL)
      : undefined;
  const batches =
    site?.generationBatches ??
    (localDatabase
      ? createGenerationBatches(
          localDatabase.db,
          client,
          artifacts,
          process.env.SELFBENCH_GENERATION_TASK_QUEUE ?? config.temporal.taskQueue,
        )
      : undefined);
  const database = site?.database ?? localDatabase;
  // Sandbox providers and customer exports pull task images through here from any configured OCI registry.
  const taskImages = config.taskImages;
  const registryGrants =
    taskImages && database
      ? createRegistryGrantStore(database.db, secret, taskImages.repository)
      : undefined;
  const registry =
    taskImages &&
    taskImageRegistry({
      client: createOciRegistryClient(taskImages),
      ...(registryGrants ? { customerGrant: (password) => registryGrants.resolve(password) } : {}),
    });
  const runStatus = async (runId: string) => {
    if (!batches) throw new RunNotFoundError(runId);
    return batches.status(runId);
  };
  // The model gateway trials call with a trial key. Hosted, the load balancer sends its path to
  // the gateway service instead (gateway/main.ts), so model streams never share the site's CPU.
  const gateway = site?.gateway && gatewayRoute(site.gateway);
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
      if (request.method === "GET" && url.pathname === "/healthz") {
        // Job workers of an older release read the commit and stop taking work.
        sendJson(response, 200, { ok: true, commit: buildCommit });
        return;
      }
      // Sandbox providers pull task images with a pull grant (see registry-grant.ts); the site
      // would otherwise answer these GETs with its page.
      if (registry && (await registry(request, url, response, secret))) return;
      if (site) {
        // The public results site's host is answered entirely by the public site.
        if (await site.resultsSite?.handle(request, url, response)) return;
        if (site.billing) {
          if (await site.billing.webhook(request, url, response)) return;
        } else if (url.pathname === STRIPE_WEBHOOK_PATH) {
          // Without the managed offering there is no billing; Stripe gets a plain 404.
          sendJson(response, 404, { error: "not found" });
          return;
        }
        if (await site.auth.handle(request, url, response)) return;
        if (await site.publicReleases.handle(request, url, response)) return;
        if (request.method === "GET" && isSitePage(url.pathname)) {
          await sendReviewAsset(request, response, "/", head);
          return;
        }
      }
      if (request.method === "GET" && isReviewAssetPath(url.pathname)) {
        await sendReviewAsset(request, response, url.pathname, head);
        return;
      }
      // Trial agents authenticate with their own signed trial key, not a user or the API token.
      if (gateway && (await gateway(request, url, response))) return;
      // Sandbox jobs authenticate with their own signed grant, not a user or the API token.
      if (
        await handleSandboxRoute(request, url, response, {
          secret,
          store: artifacts,
          client,
          ...(site?.vault ? { records: site.vault.records } : {}),
        })
      )
        return;
      if (
        site?.vault &&
        options.auth?.githubApiUrl === "https://api.github.com" &&
        request.method === "POST" &&
        url.pathname === "/api/review-dataset"
      ) {
        await reviewDataset(request, secret, response, {
          repos: createRepoStore(site.database.db),
          users: site.users,
          vault: site.vault,
          ...(site.gateway && { gateway: site.gateway }),
        });
        return;
      }
      if (
        site?.vault &&
        options.auth?.githubApiUrl === "https://api.github.com" &&
        request.method === "POST" &&
        url.pathname === "/api/review-run-access"
      ) {
        await reviewRunWorkerAccess(request, response, secret, {
          repos: createRepoStore(site.database.db),
          users: site.users,
          jobs: createReviewRunJobs(site.database.db),
        });
        return;
      }
      if (await handleSnapshotRoute(request, url, response, { secret, store: artifacts })) return;
      if (
        site?.vault &&
        options.auth &&
        request.method === "POST" &&
        url.pathname === "/api/docs-source"
      ) {
        const result = await stageBrowserDocs(request.headers.authorization, secret, {
          users: site.users,
          auth: options.auth,
          db: site.database.db,
          records: site.vault.records,
        });
        sendJson(response, result.status, result.body);
        return;
      }
      // With sign-in enabled the CLI's bearer token still works, but nothing is open by default.
      const user = site ? await site.auth.authenticate(request, config.apiToken) : undefined;
      const allowed = site
        ? (config.apiToken !== undefined && bearerMatches(request, config.apiToken)) ||
          user !== undefined
        : authorized(request, config.apiToken);
      if (!allowed) {
        sendJson(response, 401, { error: "unauthorized" });
        return;
      }
      // The operator holds the API token; a deployment without one is local and open.
      const operator =
        config.apiToken !== undefined ? bearerMatches(request, config.apiToken) : !site;
      if (
        registryGrants &&
        (await handleRegistryGrantRoute(request, url, response, {
          store: registryGrants,
          origin: config.sandboxCallback?.url ?? `http://${request.headers.host ?? "localhost"}`,
          operator,
        }))
      )
        return;
      const denied = user ? apiKeyDenies(user, request.method) : undefined;
      if (denied) {
        sendJson(response, 403, { error: denied });
        return;
      }
      if (site && options.auth && user && url.pathname.startsWith("/api/")) {
        response.setHeader("cache-control", "no-store");
        if (!requireTrustedMutation(request, response, options.auth.publicUrl, user)) return;
        if (await site.apiKeys.handle(request, url, response, user)) return;
        if (await site.billing?.handle(request, url, response, user)) return;
        if (await site.github.handle(request, url, response, user)) return;
        if (await site.repos.handle(request, url, response, user)) return;
        if (await site.pullRequests.handle(request, url, response, user)) return;
        if (await site.evaluations.handle(request, url, response, user)) return;
        if (await site.releases.handle(request, url, response, user)) return;
        if (await site.groupReleases.handle(request, url, response, user)) return;
        if (await site.benchmarkReleases.handle(request, url, response, user)) return;
        if (await site.evalReleases.handle(request, url, response, user)) return;
        if (await site.batches.handle(request, url, response, user)) return;
        if (await site.tasks.handle(request, url, response, user)) return;
        if (await site.runArtifacts.handle(request, url, response, user)) return;
      }
      if (await handleRunArtifactRoute(request, url, response, { store: artifacts, operator }))
        return;
      if (
        await handleRunRoute(request, url, response, {
          client,
          artifacts,
          batches,
          statusFor: runStatus,
          operator,
        })
      )
        return;
      sendJson(response, 404, { error: "not found" });
    } catch (error) {
      if (abortStartedResponse(response, error)) return;
      if (options.auth && sendIdentityError(response, error, options.auth.publicUrl)) return;
      if (options.auth && sendExpiredSession(response, error, options.auth.publicUrl)) return;
      sendApiError(response, error);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.apiPort, config.apiHost, resolve);
  });
  return async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    if (site) await site.close();
    await localDatabase?.close();
    await connection.close();
    await site?.database.close();
  };
}
