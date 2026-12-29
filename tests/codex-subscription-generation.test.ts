import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { eq } from "drizzle-orm";
import { requestedGeneration } from "../src/api/routes/generation-request.js";
import { createPullRequestRoutes } from "../src/api/routes/pull-requests.js";
import { loadConfig } from "../src/contracts/config/index.js";
import { createBatchStore } from "../src/db/batches.js";
import { createRepoStore } from "../src/db/repos.js";
import { gatewayRequests, orgMembers, tasks as tasksTable } from "../src/db/schema.js";
import { createTaskStore } from "../src/db/tasks.js";
import { createUserStore } from "../src/db/users.js";
import { createVault } from "../src/db/vault.js";
import { selfBenchGateway } from "../src/gateway/serve.js";
import { accounts } from "../src/gateway/subscriptions/accounts.js";
import { readTrialKey } from "../src/gateway/trial-key.js";
import { closeAgentGrant, resolveAgentAuth } from "../src/generation/pipeline/agent-auth.js";
import {
  generationEnvironment,
  saveGenerationRecords,
  stageAuthoring,
} from "../src/generation/settings/credentials.js";
import { buildRunRequest, configureGenerationRun } from "../src/generation/settings/run.js";
import { evaluationEnv, evaluationServer } from "./support/evaluation-fixture.js";
import { responsesStream } from "./support/gateway-upstream.js";
import { accessToken, connect, providers } from "./support/private-accounts.js";
import { testAuthConfig } from "./support/site-fixture.js";
import { testKey } from "./support/test-key.js";
import { artifact } from "./support/workflow-fixture.js";

const SECRET = "x".repeat(48);
const MANAGED_KEY = "managed-openrouter-never-use";
const subEnv = {
  ...evaluationEnv,
  SELFBENCH_SUBSCRIPTIONS: "embedded",
  SELFBENCH_MANAGED_OFFERING: "true",
  SELFBENCH_MANAGED_OPENROUTER_API_KEY: MANAGED_KEY,
};

test("private Codex subscription funds coding generation end-to-end with ownership isolation and no billed fallback", async () => {
  const prevEnv = { ...process.env };
  Object.assign(process.env, subEnv);
  const site = await evaluationServer(undefined, {}, subEnv);
  const vault = createVault(site.db, subEnv.SELFBENCH_EVAL_CREDENTIAL_KEY);
  const serve = selfBenchGateway(site.db, vault, SECRET, subEnv);
  const server = createServer(
    (req, res) => void serve(req, new URL(req.url ?? "/", "http://127.0.0.1"), res),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("No gateway address");
  const gwOrigin = `http://127.0.0.1:${addr.port}`;
  const script = providers([site.origin, gwOrigin], () => responsesStream("gpt-6.2-sol"));
  try {
    const { db, user, outsider, apiKeys } = site;
    const orgId = site.repo.orgId;
    await db
      .insert(orgMembers)
      .values({ orgId, userId: outsider.id, role: "admin", source: "invite" });
    const codex = await connect(site, script.replies, "openai_codex", "Codex");
    const claude = await connect(site, script.replies, "anthropic_claude_code", "Claude");
    const e2b = await vault.credentials.create(
      orgId,
      { name: "E2B", kind: "e2b", auth: "api-key", value: testKey("e2b") },
      {},
    );

    const users = createUserStore(db, { secret: testAuthConfig.sessionSecret });
    const repos = createRepoStore(db);
    const tasks = createTaskStore(db);
    const prRoutes = createPullRequestRoutes({
      config: loadConfig({}),
      auth: { githubApiUrl: "https://api.github.com" },
      users,
      repos,
      tasks,
      artifacts: site.artifacts,
      start: async () => {},
      vault,
    });
    const getOptions = async (caller: typeof user) => {
      let body = "";
      await prRoutes.handle(
        { method: "GET", headers: {} } as IncomingMessage,
        new URL(`http://localhost/api/orgs/avyay/repos/${site.repo.fullName}/generation-options`),
        {
          setHeader: () => {},
          writeHead: () => {},
          end: (chunk: string) => {
            body = chunk;
          },
        } as unknown as ServerResponse,
        caller,
      );
      return JSON.parse(body) as { credentials: { id: string }[] };
    };
    const plainKey = await apiKeys.create(user.id, { name: "plain", scope: "write" });
    const plainUser = { ...user, apiKey: plainKey.key };
    expect((await getOptions(user)).credentials.map((c) => c.id)).toContain(codex.id);
    expect((await getOptions(user)).credentials.map((c) => c.id)).not.toContain(claude.id);
    expect((await getOptions(outsider)).credentials.map((c) => c.id)).not.toContain(codex.id);
    expect((await getOptions(plainUser)).credentials.map((c) => c.id)).not.toContain(codex.id);

    const baseDraft = {
      authorModel: "openai/gpt-6.2-sol",
      verifierModel: "openai/gpt-6.2-sol",
      reasoning: "high" as const,
      modelAccess: "credential" as const,
      modelCredentialId: codex.id,
      sandbox: "e2b" as const,
      sandboxCredentialId: e2b.id,
      harborEnvironment: "e2b" as const,
      harborCredentialId: e2b.id,
    };
    const scope = { orgId, repoId: site.repo.id };
    expect(
      "status" in (await requestedGeneration({ vault }, scope, baseDraft, outsider)),
    ).toBeTrue();
    const plainReply = await requestedGeneration({ vault }, scope, baseDraft, plainUser);
    expect("status" in plainReply && plainReply.status).toBe(403);
    const claudeReply = await requestedGeneration(
      { vault },
      scope,
      {
        ...baseDraft,
        modelCredentialId: claude.id,
        authorModel: "claude-sonnet-5-5",
        verifierModel: "claude-sonnet-5-5",
      },
      user,
    );
    expect("status" in claudeReply && claudeReply.status).toBe(400);
    if ("body" in claudeReply) expect(String(claudeReply.body.error)).toContain("Claude Code");
    const badModel = await requestedGeneration(
      { vault },
      scope,
      { ...baseDraft, verifierModel: "claude-sonnet-5-5" },
      user,
    );
    expect("status" in badModel && badModel.status).toBe(400);
    if ("body" in badModel) expect(String(badModel.body.error)).toContain("Codex subscription");

    const accepted = await requestedGeneration({ vault }, scope, baseDraft, user);
    if (!("generation" in accepted) || !accepted.generation) throw new Error("Expected generation");
    const generation = accepted.generation;
    expect(generation.subscriptionUserId).toBe(user.id);
    expect(generation.routes).toMatchObject({
      author: { provider: "openai-codex", model: "openai/gpt-6.2-sol" },
      verifier: { provider: "openai-codex", model: "openai/gpt-6.2-sol" },
    });

    const runId = "pr-dari-inference-7-a1";
    await saveGenerationRecords(vault.records, runId, generation, "gh-token");
    await tasks.reserveStarted({
      repoId: site.repo.id,
      runId,
      candidateId: "cand-1",
      taskId: "cand-1",
      sourcePr: 7,
      difficulty: "medium",
      stage: "authoring",
      startedBy: user.id,
    });
    const workerEnv = await generationEnvironment(vault, runId, generation, {
      ...subEnv,
      OPENAI_API_KEY: "ambient-must-strip",
      OPENROUTER_API_KEY: "ambient-or-strip",
    });
    expect(workerEnv.OPENAI_API_KEY).toBeUndefined();
    expect(workerEnv.OPENROUTER_API_KEY).toBeUndefined();
    expect(workerEnv.SELFBENCH_MANAGED_OPENROUTER_API_KEY).toBeUndefined();
    expect(JSON.stringify(workerEnv)).not.toContain(accessToken("Codex"));

    const run = buildRunRequest(loadConfig({}), {
      runId,
      repository: { url: "https://github.com/avyay/repo", commit: "a".repeat(40) },
      provenance: artifact,
      candidateCounts: { easy: 0, medium: 1, hard: 0 },
      selfbenchCommit: "b".repeat(40),
    });
    configureGenerationRun(run, generation, loadConfig({}));
    expect((await stageAuthoring(vault, generation, "author")).provider).toBe("openai-codex");
    expect((await stageAuthoring(vault, generation, "verifier")).provider).toBe("openai-codex");

    const model = "dari/model/openai/gpt-6.2-sol";
    const postGw = (path: string, key: string, body: unknown) =>
      fetch(`${gwOrigin}/gateway/v1/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const postResponses = (key: string, input: string) =>
      postGw("responses", key, { model, input, stream: true });
    const codexAuthoring = {
      provider: "openai-codex" as const,
      model: "openai/gpt-6.2-sol",
      reasoningEffort: "high" as const,
    };
    let authorKey = "";
    for (const stage of ["author", "verifier"] as const) {
      const prefix = `runs/${runId}/${stage}/cand-1/attempt-1`;
      const resolved = await resolveAgentAuth({
        run: { ...run, authoring: codexAuthoring },
        prefix,
        label: `${stage}-cand-1`,
        stage,
        timeoutMs: 60_000,
        callback: { url: gwOrigin, secret: SECRET },
        records: vault.records,
      });
      const key = resolved.secrets.OPENAI_API_KEY ?? "";
      if (stage === "author") authorKey = key;
      expect(resolved.provider).toBe("selfbench-codex");
      expect(resolved.model).toBe(model);
      expect(key).toStartWith("sbk_");
      expect(readTrialKey(key, SECRET)).toMatchObject({
        thinking: "high",
        generation: { userId: user.id, runId, stage, grant: expect.any(String) },
      });
      expect(JSON.stringify(resolved)).not.toContain(accessToken("Codex"));
      expect(JSON.stringify(resolved)).not.toContain(MANAGED_KEY);

      const res = await postResponses(key, "hi");
      expect(res.status).toBe(200);
      await res.text();
      expect(script.calls.at(-1)?.authorization).toBe(`Bearer ${accessToken("Codex")}`);
      expect((await postGw("chat/completions", key, { model, messages: [] })).status).toBe(403);
      if (stage === "verifier") {
        await closeAgentGrant(prefix, vault.records);
        expect((await postResponses(key, "late")).status).toBe(403);
      }
    }

    const recorded = await db
      .select()
      .from(gatewayRequests)
      .where(eq(gatewayRequests.credentialId, codex.id));
    expect(recorded).toHaveLength(2);
    expect(recorded.every((row) => row.model === "openai/gpt-6.2-sol")).toBeTrue();

    await db
      .update(tasksTable)
      .set({ pipelineStatus: "accepted" })
      .where(eq(tasksTable.runId, runId));
    expect((await postResponses(authorKey, "late")).status).toBe(403);

    // Batch keys require an active batch phase and are revoked immediately when cancelled.
    const batchRunId = "batch-codex-1";
    const batchRun = { ...run, runId: batchRunId, authoring: codexAuthoring };
    const batches = createBatchStore(db);
    await batches.create({
      run: batchRun,
      taskQueue: "q",
      phase: "discovering",
      shards: [],
      candidates: [],
    });
    await saveGenerationRecords(vault.records, batchRunId, generation, "gh-token");
    const batchAuth = await resolveAgentAuth({
      run: batchRun,
      prefix: `runs/${batchRunId}/discovery/wave-1/shard-0/attempt-1`,
      label: "discover-1-0",
      stage: "author",
      timeoutMs: 60_000,
      callback: { url: gwOrigin, secret: SECRET },
      records: vault.records,
    });
    const batchKey = batchAuth.secrets.OPENAI_API_KEY ?? "";
    const batchOk = await postResponses(batchKey, "discover");
    expect(batchOk.status).toBe(200);
    await batchOk.text();
    await batches.cancel(batchRunId);
    expect((await postResponses(batchKey, "cancelled")).status).toBe(403);

    await accounts(vault, { orgId, userId: user.id }).remove(codex.id);
    await expect(generationEnvironment(vault, runId, generation, subEnv)).rejects.toThrow(
      "Private Codex subscription is unavailable",
    );
  } finally {
    script.restore();
    server.closeAllConnections();
    server.close();
    await site.close();
    process.env = prevEnv;
  }
}, 20_000);
