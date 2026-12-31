import type { Client } from "@temporalio/client";
import type { ArtifactStore } from "../artifacts/index.js";
import type { SelfBenchConfig } from "../contracts/config/index.js";
import { managedOfferingEnabled } from "../contracts/config/managed.js";
import type { GenerationReference } from "../contracts/generation.js";
import { createApiKeyStore } from "../db/api-keys.js";
import { createBenchmarkStore } from "../db/benchmarks.js";
import { createBillingStore } from "../db/billing.js";
import { type OpenDatabase, openDatabase } from "../db/client.js";
import { withEvaluationStore } from "../db/evaluations.js";
import { createGroupStore } from "../db/groups.js";
import { createRegistryGrantStore } from "../db/registry-grants.js";
import { createReleaseStore } from "../db/releases.js";
import { createRepoStore } from "../db/repos.js";
import { createRunStore } from "../db/runs.js";
import { createTaskStore } from "../db/tasks.js";
import { createUsageStore } from "../db/usage.js";
import { createUserStore } from "../db/users.js";
import { createVault, type Vault } from "../db/vault.js";
import {
  benchmarkWiring,
  evaluationRegrader,
  evaluationResumer,
  evaluationStarter,
  evaluationStopper,
  failureExplainer,
  modelSummarizer,
  taskAuditor,
} from "../evaluation/start.js";
import { gatewayDependencies } from "../gateway/serve.js";
import { createGenerationBatches } from "../generation/batches/service.js";
import { loadStripeConfig } from "../generation/billing/config.js";
import { generationCost } from "../generation/billing/cost-status.js";
import { startBillingDispatcher } from "../generation/billing/outbox.js";
import { reviewClients } from "../generation/review/clients.js";
import { generationRecordPath } from "../generation/settings/credentials.js";
import { suggestionClient } from "../generation/suggestions/client.js";
import { temporalStarter, temporalTaskWorkflows } from "../generation/tasks/workflow-client.js";
import { projectRoot } from "../lib/project-paths.js";
import { releasedTrials } from "../public/release-sources.js";
import {
  selfBenchTaskImagesWorkflow,
  taskImagesWorkflowId,
  taskReviewChanged,
} from "../workflows/coding/build-task-images.js";
import { activitySource } from "./activity.js";
import type { AuthConfig } from "./auth/config.js";
import { createIndexNow } from "./indexnow.js";
import { createRateLimiter } from "./rate-limit.js";
import { releaseLineRoutes } from "./release-lines.js";
import { createResultsSite, type ResultsSite } from "./results-site.js";
import { type ApiKeyRoutes, createApiKeyRoutes } from "./routes/api-keys.js";
import { createSiteAuth, type SiteAuth } from "./routes/auth.js";
import { type BatchRoutes, createBatchRoutes } from "./routes/batches.js";
import type { BenchmarkReleaseRoutes } from "./routes/benchmark-releases.js";
import { type BillingRoutes, createBillingRoutes } from "./routes/billing.js";
import type { EvalReleaseRoutes } from "./routes/eval-releases.js";
import { createEvaluationRoutes } from "./routes/evaluations.js";
import { createGitHubRepoRoutes, type GitHubRepoRoutes } from "./routes/github-repos.js";
import type { GroupReleaseRoutes } from "./routes/group-releases.js";
import { createPublicReleaseRoutes, type PublicReleaseRoutes } from "./routes/public-releases.js";
import { createPullRequestRoutes, type PullRequestRoutes } from "./routes/pull-requests.js";
import type { ReleaseRoutes } from "./routes/releases.js";
import { type ConnectedRepoRoutes, createConnectedRepoRoutes } from "./routes/repos.js";
import { createRepoRunArtifactRoutes, type RepoRunArtifactRoutes } from "./routes/run-artifacts.js";
import { createTaskRoutes, type TaskRoutes } from "./routes/tasks.js";

interface Site {
  users: ReturnType<typeof createUserStore>;
  readonly auth: SiteAuth;
  readonly apiKeys: ApiKeyRoutes;
  readonly github: GitHubRepoRoutes;
  readonly repos: ConnectedRepoRoutes;
  readonly tasks: TaskRoutes;
  readonly runArtifacts: RepoRunArtifactRoutes;
  readonly batches: BatchRoutes;
  readonly pullRequests: PullRequestRoutes;
  readonly evaluations: ReturnType<typeof createEvaluationRoutes>;
  /** Present only with the managed offering; a BYOK-only deployment has no billing routes. */
  readonly billing?: BillingRoutes;
  readonly releases: ReleaseRoutes;
  readonly groupReleases: GroupReleaseRoutes;
  readonly benchmarkReleases: BenchmarkReleaseRoutes;
  readonly evalReleases: EvalReleaseRoutes;
  /** Routes that need no sign-in; selfbench.dev reads published releases from them. */
  readonly publicReleases: PublicReleaseRoutes;
  /** selfbench.dev itself, answered on its own host by this same server, when configured. */
  readonly resultsSite?: ResultsSite;
  readonly database: OpenDatabase;
  /** The evaluation credential vault, when SELFBENCH_EVAL_CREDENTIAL_KEY is set. */
  readonly vault?: Vault;
  readonly gateway?: ReturnType<typeof gatewayDependencies>;
  generationBatches: ReturnType<typeof createGenerationBatches>;
  close(): Promise<void>;
}

export async function openSite(
  auth: AuthConfig,
  config: SelfBenchConfig,
  client: Client,
  artifacts: ArtifactStore,
  /** Tags for the results site pages' head: the telemetry config. */
  head: string,
  secret: string,
): Promise<Site> {
  const database = await openDatabase(auth.databaseUrl);
  artifacts = withEvaluationStore(artifacts, database.db);
  const source = activitySource(client);
  const users = createUserStore(database.db, { secret: auth.sessionSecret });
  const apiKeys = createApiKeyStore(database.db);
  const managedOffering = managedOfferingEnabled();
  const stripe = loadStripeConfig();
  const billingStore = createBillingStore(database.db, !!stripe);
  const billingDispatcher = stripe ? startBillingDispatcher(billingStore, stripe) : undefined;
  const publicUrl = auth.publicUrl;
  const repos = createRepoStore(database.db);
  const tasks = createTaskStore(database.db);
  const taskStores = { users, repos, tasks, artifacts };
  const runs = createRunStore(database.db);
  const usage = createUsageStore(database.db);
  const releases = createReleaseStore(database.db);
  const groups = createGroupStore(database.db);
  // Unset means no public results site: no host serves it and nothing links to it.
  const resultsSiteUrl = process.env.SELFBENCH_RESULTS_SITE_URL?.trim().replace(/\/+$/, "") || null;
  // Only prod's site may be indexed; dev's, and any local run, never tells a search engine.
  const indexable = process.env.SELFBENCH_RESULTS_SITE_INDEX === "true";
  const indexNow =
    resultsSiteUrl && indexable ? createIndexNow({ siteUrl: resultsSiteUrl }) : undefined;
  // Anonymous reads share this server with the app: one scraper must not slow the app down.
  const limiter = createRateLimiter({
    perMinute: 300,
    burst: 60,
    onLimit: (client) => console.warn(`public site rate limit refused requests from ${client}`),
  });
  const publicReleases = createPublicReleaseRoutes(releases, {
    limiter,
    artifacts,
    trials: releasedTrials(database.db, artifacts),
  });
  const benchmarks = createBenchmarkStore(database.db);
  /** Reads the public lines afresh and tells search engines which pages changed. */
  const publicChanged = (paths: string[]) => {
    publicReleases.refresh();
    void indexNow?.changed(paths);
  };
  const generationQueue = process.env.SELFBENCH_GENERATION_TASK_QUEUE;
  const vault = process.env.SELFBENCH_EVAL_CREDENTIAL_KEY
    ? createVault(database.db, process.env.SELFBENCH_EVAL_CREDENTIAL_KEY)
    : undefined;
  // Hosted generation also needs its own queue; without one only evaluations use the vault.
  const generationVault = generationQueue ? vault : undefined;
  const queue = generationQueue ?? config.temporal.taskQueue;
  const batches = createGenerationBatches(database.db, client, artifacts, queue);
  // Trials and reviews share the same spend guard, including usage awaiting persistence.
  const gateway = vault && gatewayDependencies(database.db, vault, secret);
  const exportRepository = config.taskImages?.repository;
  return {
    users,
    close: async () => {
      await billingDispatcher?.close();
    },
    generationBatches: batches,
    ...(managedOffering
      ? {
          billing: createBillingRoutes({
            users,
            store: billingStore,
            ...(stripe ? { config: stripe } : {}),
            publicUrl,
          }),
        }
      : {}),
    auth: createSiteAuth({
      config: auth,
      users,
      apiKeys,
      ...(vault ? { records: vault.records } : {}),
      managedOffering,
    }),
    apiKeys: createApiKeyRoutes({ keys: apiKeys, publicUrl }),
    evaluations: createEvaluationRoutes({
      usageDb: database.db,
      users,
      repos,
      // Customers pull an export's images through `/v2/` with a grant on the task image repository.
      ...(exportRepository && config.sandboxCallback?.secret
        ? {
            customerExports: {
              repository: exportRepository,
              grants: createRegistryGrantStore(
                database.db,
                config.sandboxCallback.secret,
                exportRepository,
              ),
            },
          }
        : {}),
      benchmarks,
      groups,
      publicLines: { store: releases, changed: publicChanged },
      tasks,
      artifacts,
      publicUrl,
      ...(vault ? { vault } : {}),
      start: evaluationStarter(client, config.temporal.taskQueue),
      stop: evaluationStopper(client),
      resume: evaluationResumer(client),
      regrade: evaluationRegrader(client, config.temporal.taskQueue),
      explain: failureExplainer(client, config.temporal.taskQueue),
      audit: taskAuditor(client, config.temporal.taskQueue),
      summarize: modelSummarizer(client, config.temporal.taskQueue),
      ...benchmarkWiring(client, config.temporal.taskQueue),
      githubApiUrl: auth.githubApiUrl,
    }),
    github: createGitHubRepoRoutes({ config: auth, users }),
    ...releaseLineRoutes({
      ...{ db: database.db, artifacts, users, repos, groups, benchmarks, releases },
      ...{ publicUrl, resultsSiteUrl, githubApiUrl: auth.githubApiUrl, publicChanged },
    }),
    publicReleases,
    ...(resultsSiteUrl
      ? {
          resultsSite: createResultsSite({
            siteUrl: resultsSiteUrl,
            appUrl: publicUrl,
            indexable,
            root: `${projectRoot(import.meta.url)}/dist/site`,
            publicRoutes: publicReleases,
            limiter,
            head,
          }),
        }
      : {}),
    repos: createConnectedRepoRoutes({ db: database.db, config: auth, users, repos, source }),
    runArtifacts: createRepoRunArtifactRoutes({ users, repos, runs, tasks, artifacts }),
    batches: createBatchRoutes({
      config,
      ...(generationVault ? { vault: generationVault } : {}),
      auth,
      users,
      repos,
      runs,
      artifacts,
      start: (input) => batches.start(input),
      status: (runId) => batches.status(runId),
      cancel: (runId) => batches.cancel(runId),
      billing: billingStore,
    }),
    tasks: createTaskRoutes({
      ...taskStores,
      workflows: temporalTaskWorkflows(client),
      ...(config.taskImages
        ? {
            reviewChanged: async (taskRowId: number) => {
              await client.workflow.signalWithStart(selfBenchTaskImagesWorkflow, {
                workflowId: taskImagesWorkflowId(taskRowId),
                taskQueue: queue,
                args: [taskRowId],
                signal: taskReviewChanged,
              });
            },
          }
        : {}),
      ...(generationVault
        ? {
            cost: async (runId, orgId, candidateId, live) => {
              const saved = await generationVault.records.read<GenerationReference>(
                generationRecordPath(runId),
              );
              const generation = saved?.value;
              if (!generation || (generation.orgId ?? generation.ownerId) !== orgId)
                return undefined;
              return generationCost(
                await usage.summary(runId, orgId, { candidateId }),
                generation.settings.sandbox === "managed" ? "e2b" : generation.settings.sandbox,
                generation.settings.authorModel,
                live,
              );
            },
          }
        : {}),
    }),
    pullRequests: createPullRequestRoutes({
      ...reviewClients(database.db, client, queue, generationVault, config.sandboxCallback),
      ...(gateway && { reviewGateway: gateway }),
      ...(generationVault && { suggestions: suggestionClient(database.db, client, queue) }),
      config,
      auth,
      ...(generationVault ? { vault: generationVault } : {}),
      ...taskStores,
      billing: billingStore,
      publicUrl,
      workflows: temporalTaskWorkflows(client),
      start: temporalStarter(client, queue),
    }),
    database,
    ...(gateway && { gateway }),
    ...(vault ? { vault } : {}),
  };
}
