import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionSigner, SESSION_COOKIE } from "../../src/api/auth/session.js";
import { createSiteAuth } from "../../src/api/routes/auth.js";
import { createEvaluationRoutes } from "../../src/api/routes/evaluations.js";
import { LocalArtifactStore } from "../../src/artifacts/index.js";
import { scopeKey, scopeOf } from "../../src/contracts/evaluation-scope.js";
import { apiKeyDenies, createApiKeyStore } from "../../src/db/api-keys.js";
import { createBenchmarkStore } from "../../src/db/benchmarks.js";
import { withEvaluationStore } from "../../src/db/evaluations.js";
import { createRepoStore } from "../../src/db/repos.js";
import { createTaskStore } from "../../src/db/tasks.js";
import { createUserStore } from "../../src/db/users.js";
import { createVault, type Vault } from "../../src/db/vault.js";
import type { TaskAuditRequest } from "../../src/evaluation/summaries/task-audit.js";
import type { EvaluationInput, FailedTrial } from "../../src/evaluation/types.js";
import { type FixtureRoutes, inlineBenchmarkAdder } from "./benchmark-adder.js";
import { testAuthConfig, testDatabase } from "./site-fixture.js";
import { seedTasks } from "./task-rows.js";

export const evaluationEnv = {
  SELFBENCH_EVAL_CREDENTIAL_KEY: "a".repeat(64),
};
export const testModelSecret = "test-model-secret-never-publish";

/** A saved batch input backed by an OpenAI key and an E2B key in organization 1. */
export async function credentialedInput(
  vault: Vault,
  change: (input: EvaluationInput) => void = () => {},
): Promise<EvaluationInput> {
  const model = await vault.credentials.create(
    1,
    { name: "Model", kind: "openai", auth: "api-key", value: testModelSecret },
    {},
  );
  const sandbox = await vault.credentials.create(
    1,
    { name: "Sandbox", kind: "e2b", auth: "api-key", value: "sandbox-secret" },
    {},
  );
  const input: EvaluationInput = {
    ...evaluationInput(),
    sandbox: "e2b",
    credentialOrgId: 1,
    batchId: crypto.randomUUID(),
    credentials: {
      modelCredentialId: model.id,
      sandboxCredentialId: sandbox.id,
      provider: "openai",
    },
  };
  change(input);
  await vault.batches.insert({
    id: input.batchId ?? "",
    orgId: 1,
    scope: scopeOf(input),
    createdAt: input.createdAt,
    signature: "test",
    inputs: [input],
  });
  return input;
}

export function evaluationInput(): EvaluationInput {
  return {
    id: crypto.randomUUID(),
    repoId: 1,
    tenant: "avyay",
    startedBy: "avyay",
    createdAt: new Date().toISOString(),
    model: "openai-test",
    modelName: "openai/test-model",
    harnesses: ["codex"],
    sandbox: "docker",
    tasks: [{ runId: "run-one", taskId: "task-one", bundleKey: "tasks/task.tar.gz" }],
  };
}
/**
 * `github` makes the repository connected as public, with GitHub now reporting it as `private`;
 * without it the repository is connected as private.
 */
export async function evaluationServer(
  vault?: Vault,
  { registryFetch, sessionFixture, ...logins }: FixtureRoutes = {},
  env: NodeJS.ProcessEnv = evaluationEnv,
  github?: { private: boolean },
) {
  const directory = await mkdtemp(join(tmpdir(), "evaluation-routes-"));
  const database = await testDatabase();
  const artifacts = withEvaluationStore(new LocalArtifactStore(directory), database.db);
  const users = createUserStore(database.db, { secret: testAuthConfig.sessionSecret });
  const base = { scopes: "repo", orgs: [] };
  const user = await users.upsert({ githubId: 1, login: "avyay", token: "github-secret", ...base });
  const outsider = await users.upsert({
    githubId: 2,
    login: "outsider",
    token: "other-secret",
    ...base,
  });
  const tenant = (await users.orgsFor(user.id))[0];
  if (!tenant) throw new Error("Missing test tenant");
  const repos = createRepoStore(database.db);
  const repo = await repos.connect({
    orgId: tenant.id,
    githubId: 1,
    fullName: "avyay/repo",
    defaultBranch: "main",
    private: !github,
    connectedBy: user.id,
  });
  const secondRepo = await repos.connect({
    orgId: tenant.id,
    githubId: 2,
    fullName: "avyay/other",
    defaultBranch: "main",
    private: true,
    connectedBy: user.id,
  });
  const tasks = createTaskStore(database.db);
  const seed = [
    {
      repoId: repo.id,
      runId: "run-one",
      candidateId: "candidate-one",
      taskId: "task-one",
      pipelineStatus: "accepted" as const,
      difficulty: "easy" as const,
      bundleKey: "tasks/task.tar.gz",
    },
    {
      repoId: secondRepo.id,
      runId: "run-other",
      candidateId: "candidate-other",
      taskId: "task-other",
      pipelineStatus: "accepted" as const,
      difficulty: "easy" as const,
      bundleKey: "tasks/other.tar.gz",
    },
  ];
  await seedTasks(database.db, seed);
  const approved = await tasks.find(repo.id, "run-one", "task-one");
  if (!approved) throw new Error("Missing fixture task");
  await tasks.review(approved.id, { decision: "approve", note: "Reviewed", userId: user.id });
  const [starts, stops, resumes, explains, audits] = [
    [] as EvaluationInput[],
    [] as string[],
    [] as string[],
    [] as FailedTrial[],
    [] as TaskAuditRequest[],
  ];
  let explainState: { running: boolean; endedAt?: number } = { running: false };
  let [failStart, resumeRunning] = [false, true];
  const apiKeys = createApiKeyStore(database.db);
  const benchmarks = createBenchmarkStore(database.db);

  const auth = createSiteAuth({
    config: testAuthConfig,
    users,
    apiKeys,
    fetchImpl: (async (input, init) => {
      if (String(input) !== `${testAuthConfig.githubApiUrl}/user`) {
        throw new Error("Unexpected mock GitHub request");
      }
      const token = new Headers(init?.headers).get("authorization");
      if (token === "Bearer github-secret") return Response.json({ id: 1 });
      if (token === "Bearer other-secret") return Response.json({ id: 2 });
      return new Response(null, { status: 401 });
    }) as typeof fetch,
  });
  let publicUrl = "";
  const server = createServer(async (request, response) => {
    try {
      const signedIn = await auth.authenticate(request);
      if (!signedIn) {
        response.writeHead(401).end();
        return;
      }
      const denied = apiKeyDenies(signedIn, request.method);
      if (denied) {
        response.writeHead(403, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: denied }));
        return;
      }
      const sessionVault = await sessionFixture?.(signedIn.id, request, response);
      if (response.writableEnded) return;
      const routes = createEvaluationRoutes({
        users,
        repos,
        benchmarks,
        tasks,
        artifacts,
        publicUrl,
        addBenchmark: inlineBenchmarkAdder({ artifacts, benchmarks, env, registryFetch }),
        ...logins,
        env,
        githubApiUrl: testAuthConfig.githubApiUrl,
        // OpenRouter lists no vendor endpoint, so gateway runs keep their route's pricing.
        fetch: (async (input: string | URL) =>
          github && String(input) === `${testAuthConfig.githubApiUrl}/repositories/1`
            ? Response.json({ id: 1, full_name: "avyay/repo", private: github.private })
            : new Response(null, { status: 404 })) as unknown as typeof fetch,
        vault:
          sessionVault ??
          vault ??
          createVault(
            database.db,
            env.SELFBENCH_EVAL_CREDENTIAL_KEY ?? evaluationEnv.SELFBENCH_EVAL_CREDENTIAL_KEY,
          ),
        async start(input) {
          if (failStart) throw new Error("mock connection lost");
          starts.push(input);
        },
        async stop(scope, id) {
          stops.push(`evaluation/${scopeKey(scope)}/${id}`);
        },
        async resume(scope, id) {
          if (!resumeRunning) return false;
          resumes.push(`evaluation/${scopeKey(scope)}/${id}`);
          return true;
        },
        explain: {
          async start(trial) {
            explains.push(trial);
          },
          async state() {
            return explainState;
          },
        },
        audit: {
          async start(request) {
            audits.push(request);
          },
          async state() {
            return { running: false };
          },
        },
      });
      if (
        !(await routes.handle(request, new URL(request.url ?? "/", publicUrl), response, signedIn))
      )
        response.writeHead(404).end();
    } catch {
      response
        .writeHead(503, { "content-type": "application/json" })
        .end('{"error":"Submission not confirmed"}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  publicUrl = `http://127.0.0.1:${address.port}`;
  const signer = createSessionSigner(testAuthConfig.sessionSecret);
  return {
    users,
    user,
    apiKeys,
    artifacts,
    directory,
    db: database.db,
    tasks,
    repos,
    repo,
    starts,
    stops,
    resumes,
    explains,
    audits,
    outsider,
    origin: publicUrl,
    base: "/api/orgs/avyay/repos/avyay/repo/evaluations",
    benchmarks: "/api/orgs/avyay/benchmarks",
    failStart: (value: boolean) => {
      failStart = value;
    },
    setResumeRunning: (value: boolean) => {
      resumeRunning = value;
    },
    setExplainState: (value: { running: boolean; endedAt?: number }) => {
      explainState = value;
    },
    request: (path: string, init: RequestInit = {}, githubId: number | null = 1) =>
      fetch(`${publicUrl}${path}`, {
        ...init,
        headers: {
          origin: publicUrl,
          "content-type": "application/json",
          ...(githubId === null ? {} : { cookie: `${SESSION_COOKIE}=${signer.issue(githubId)}` }),
          ...init.headers,
        },
      }),
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await database.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
