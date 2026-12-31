import { expect, test } from "bun:test";
import { type IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { reviewDataset } from "../src/api/routes/review-dataset.js";
import { reviewBatchRoute } from "../src/api/routes/review-datasets.js";
import type { FollowupLead } from "../src/code-review/history/index.js";
import { createVault } from "../src/db/vault.js";
import { gatewayDependencies } from "../src/gateway/serve.js";
import { accounts } from "../src/gateway/subscriptions/accounts.js";
import { datasetJob } from "../src/generation/review/job.js";
import { batchModels, generationReviewers } from "../src/generation/review/models.js";
import { scopeProblem } from "../src/generation/review/scope.js";
import {
  DATASET_GRANT,
  type DatasetKey,
  type DatasetScope,
} from "../src/generation/review/types.js";
import { signToken } from "../src/lib/signed-token.js";
import { evaluationEnv, evaluationServer } from "./support/evaluation-fixture.js";
import { responsesStream } from "./support/gateway-upstream.js";
import { connect, providers } from "./support/private-accounts.js";
import { testKey } from "./support/test-key.js";

test("verification calls the owner's Codex plan without a model key and stops on disconnect", async () => {
  const env = { ...evaluationEnv, SELFBENCH_SUBSCRIPTIONS: "embedded" };
  const site = await evaluationServer(undefined, {}, env);
  const vault = createVault(site.db, env.SELFBENCH_EVAL_CREDENTIAL_KEY);
  const deps = gatewayDependencies(site.db, vault, "x".repeat(48), env);
  const script = providers([site.origin], () => responsesStream("gpt-6-luna"));
  try {
    const plan = await connect(site, script.replies, "openai_codex", "Plan");
    const key = {
      orgId: site.repo.orgId,
      userId: site.user.id,
      repoId: site.repo.id,
      id: crypto.randomUUID(),
    };
    const selection = { credentialId: plan.id, model: "gpt-6-luna" };
    const scope = {
      protocol: "validationbench-v1" as const,
      repository: "fixture/data",
      githubId: 12,
      limit: 1,
      reviewers: [selection],
    };
    expect(scopeProblem({ ...scope, reviewers: [selection, selection, selection] })).toContain(
      "different underlying vendors",
    );
    await expect(batchModels(deps, key, scope)).rejects.toThrow();
    await expect(
      batchModels(deps, { ...key, userId: site.outsider.id }, scope, vault),
    ).rejects.toThrow();
    const claude = await connect(site, script.replies, "anthropic_claude_code", "Claude");
    for (const credentialId of [claude.id, plan.id]) {
      await expect(
        batchModels(
          deps,
          key,
          { ...scope, reviewers: [{ credentialId, model: "claude-sonnet-5-5" }] },
          vault,
        ),
      ).rejects.toThrow("unavailable");
    }
    const models = await batchModels(deps, key, scope, vault);
    const [reviewer] = generationReviewers(
      {
        ...deps,
        recordUsage(entry) {
          expect(entry.credentialId).toBe(plan.id);
          expect(entry.tags).toEqual({
            run: key.id,
            trial: `${key.id}/7`,
            role: "review-dataset-causality",
          });
          expect(entry.costUsd).toBeGreaterThan(0);
          deps.recordUsage(entry);
        },
      },
      key,
      scope,
      7,
      models,
      async () => true,
      new AbortController().signal,
    );
    if (!reviewer) throw Error("missing reviewer");
    const complete = () => reviewer.complete("review", { diff: "fixture" }, "causality");
    expect(await complete()).toBe("served by gpt-6-luna");
    expect(script.calls).toHaveLength(1);
    expect(script.calls[0]?.path).toContain("responses");
    await accounts(vault, key).remove(plan.id);
    await expect(complete()).rejects.toThrow("access");
    expect(script.calls).toHaveLength(1);
  } finally {
    script.restore();
    await site.close();
  }
}, 15000);

test("a mixed verification batch requires subscription permission and its signed worker callback stops after revocation", async () => {
  const env = { ...evaluationEnv, SELFBENCH_SUBSCRIPTIONS: "embedded" };
  const site = await evaluationServer(undefined, {}, env);
  const vault = createVault(site.db, env.SELFBENCH_EVAL_CREDENTIAL_KEY);
  const gateway = gatewayDependencies(site.db, vault, "x".repeat(48), env);
  const script = providers([site.origin], () =>
    Response.json({ id: 1, full_name: "avyay/repo", name: "repo" }),
  );
  try {
    const plan = await connect(site, script.replies, "openai_codex", "Plan");
    const key = {
      orgId: site.repo.orgId,
      userId: site.user.id,
      repoId: site.repo.id,
      id: crypto.randomUUID(),
    };
    const shared = await vault.credentials.create(
      key.orgId,
      { kind: "openrouter", auth: "api-key", name: "Shared", value: testKey("openrouter") },
      env,
    );
    const reviewers = [
      { credentialId: plan.id, model: "gpt-6-luna" },
      ...["claude-sonnet-5-5", "gemini-3.8-flash"].map((model) => ({
        credentialId: shared.id,
        model,
      })),
    ];
    const job = datasetJob(vault, key);
    const common = {
      users: site.users,
      repos: { find: async () => ({ ...site.repo, codeReview: true }) },
      vault,
    };
    const options = {
      ...common,
      auth: { githubApiUrl: "https://api.github.com" },
      reviewGateway: gateway,
      reviewBatches: {
        async start(
          owner: Omit<DatasetKey, "id">,
          scope: DatasetScope,
          { githubId: userGithubId }: { githubId: number },
        ) {
          expect(owner.userId).toBe(key.userId);
          await job.create({ scope, userGithubId, expires: Date.now() + 60000, discovered: [30] });
          return { id: key.id };
        },
      },
    } as unknown as Parameters<typeof reviewBatchRoute>[0];
    const submit = async (subscriptions: boolean) => {
      const request = Object.assign(
        Readable.from([JSON.stringify({ reviewers, limit: 1, confirmModelAccess: true })]),
        { method: "POST" },
      ) as IncomingMessage;
      const response = new ServerResponse(request);
      await reviewBatchRoute(
        options,
        request,
        new URL("/api/orgs/avyay/repos/avyay/repo/code-review/batches", site.origin),
        response,
        {
          ...site.user,
          apiKey: {
            id: 1,
            name: "fixture",
            scope: "write",
            ...(subscriptions && { subscriptions: true }),
          },
        },
      );
      return response.statusCode;
    };
    expect(await submit(false)).toBe(400);
    expect(await submit(true)).toBe(202);
    expect((await job.read()).value.scope.reviewers).toEqual(reviewers);
    await job.updatePull(30, () => ({ lead: { pullNumber: 7 } as FollowupLead }));
    await accounts(vault, key).remove(plan.id);
    const grant = signToken(
      { ...key, op: "generate", pull: 7, fixes: [30], expires: Date.now() + 60000 },
      gateway.secret,
      DATASET_GRANT,
    );
    const request = { headers: { authorization: `Bearer ${grant}` } } as IncomingMessage;
    const response = new ServerResponse(request);
    await reviewDataset(request, gateway.secret, response, { ...common, gateway });
    expect(response.statusCode).toBe(200);
    expect((await job.read()).value.halted).toBe(true);
  } finally {
    script.restore();
    await site.close();
  }
}, 15000);
