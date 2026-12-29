import { expect, spyOn, test } from "bun:test";
import { orgMembers } from "../src/db/schema.js";
import { createVault } from "../src/db/vault.js";
import { initialEvaluation, saveEvaluation } from "../src/evaluation/store.js";
import { evaluationEnv, evaluationServer } from "./support/evaluation-fixture.js";
import { gzippedTar } from "./support/tar.js";

const env = { ...evaluationEnv, SELFBENCH_SUBSCRIPTIONS: "embedded" };
const path = "/api/orgs/avyay/subscriptions";

// Only a write key created with subscriptions may manage its owner's accounts, list, start and
// resume runs on them, and read what is left of them.
test("a key with subscriptions runs its owner's private account; other keys and owners cannot", async () => {
  const site = await evaluationServer(undefined, {}, env);
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  let usageStatus = 200;
  const original = globalThis.fetch;
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === site.origin) return original(input, init);
    if (url.pathname === "/api/oauth/usage")
      return usageStatus === 200
        ? Response.json({
            five_hour: { utilization: 40, resets_at: resetsAt },
            seven_day: { utilization: 100, resets_at: resetsAt },
          })
        : Response.json({}, { status: usageStatus });
    return Response.json({
      access_token: "secret-access",
      refresh_token: "secret-refresh",
      expires_in: 3600,
      account: { email_address: "owner@private.test" },
    });
  }) as typeof fetch);
  const post = (route: string, body: unknown) =>
    site.request(route, { method: "POST", body: JSON.stringify(body) });
  try {
    const { db, user, outsider, apiKeys } = site;
    const orgId = site.repo.orgId;
    await db
      .insert(orgMembers)
      .values({ orgId, userId: outsider.id, role: "admin", source: "invite" });
    const start = await (await post(path, { kind: "anthropic_claude_code", name: "Work" })).json();
    const state = new URL(start.authorization.url).searchParams.get("state");
    const code = `approval#${state}`;
    expect((await post(path, { attempt: start.attempt, code })).ok).toBeTrue();
    const [account] = await (await site.request(path)).json();

    const plain = await apiKeys.create(user.id, { name: "plain", scope: "write" });
    const opted = await apiKeys.create(user.id, {
      name: "runs",
      scope: "write",
      subscriptions: true,
    });
    const reader = await apiKeys.create(user.id, { name: "r", scope: "read", subscriptions: true });
    const other = await apiKeys.create(outsider.id, {
      name: "o",
      scope: "write",
      subscriptions: true,
    });
    expect(opted.key.subscriptions).toBeTrue();
    expect(reader.key.subscriptions).toBeUndefined();
    const as = (secret: string, route: string, body?: unknown) =>
      site.request(
        route,
        {
          ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
          headers: { authorization: `Bearer ${secret}` },
        },
        null,
      );

    const listed = async (secret: string) =>
      (await (await as(secret, "/api/orgs/avyay/credentials")).json()).privateAccounts;
    expect(await listed(plain.secret)).toBeUndefined();
    expect(await listed(reader.secret)).toBeUndefined();
    expect(await listed(other.secret)).toEqual([]);
    const visible = await (await as(opted.secret, "/api/orgs/avyay/credentials")).json();
    expect(visible.privateAccounts).toEqual([account]);
    expect(JSON.stringify(visible)).not.toMatch(/secret-access|secret-refresh|private\.test/);
    const limits = `${path}/limits`;
    for (const { secret } of [plain, reader]) expect((await as(secret, limits)).status).toBe(403);
    expect(await (await as(other.secret, limits)).json()).toEqual({ accounts: [] });
    const { id, name, subscription } = account;
    const read = await (await as(opted.secret, limits)).json();
    expect(read).toEqual({
      accounts: [
        {
          id,
          name,
          subscription,
          limits: [
            { minutes: 300, utilization: 0.4, resetsAt },
            { minutes: 10_080, utilization: 1, resetsAt },
          ],
        },
      ],
    });
    // One account the provider won't report on doesn't fail the read.
    usageStatus = 429;
    const failed = await (await as(opted.secret, limits)).json();
    expect(failed.accounts[0]).toMatchObject({ id, limits: [], error: expect.any(String) });
    expect((await as(opted.secret, limits, { remove: id })).status).toBe(405);
    // The key connects and removes accounts too; others can neither see nor touch them.
    const begin = { kind: "anthropic_claude_code", name: "Key" };
    for (const { secret } of [plain, reader]) {
      expect((await as(secret, path)).status).toBe(403);
      expect((await as(secret, path, begin)).status).toBe(403);
      expect((await as(secret, path, { remove: account.id })).status).toBe(403);
    }
    expect(await (await as(other.secret, path)).json()).toEqual([]);
    expect((await as(other.secret, path, { remove: account.id })).ok).toBeFalse();
    const begun = await (await as(opted.secret, path, begin)).json();
    const keyCode = `approval#${new URL(begun.authorization.url).searchParams.get("state")}`;
    const finished = await as(opted.secret, path, { attempt: begun.attempt, code: keyCode });
    expect(await finished.json()).toEqual({ status: "connected" });
    const both = await (await as(opted.secret, path)).text();
    expect(JSON.parse(both)).toHaveLength(2);
    expect(both).not.toMatch(/secret-access|secret-refresh|private\.test/);
    expect((await as(opted.secret, path, { remove: begun.attempt })).ok).toBeTrue();
    expect(await (await site.request(path)).json()).toEqual([account]);

    await site.artifacts.put(
      "tasks/task.tar.gz",
      await gzippedTar({
        "harbor-task/task.toml": 'version = "1.0"',
        "harbor-task/instruction.md": "Read the greeting.",
        "harbor-task/tests/test.sh": "#!/bin/sh\n",
      }),
      "application/gzip",
    );
    const vault = createVault(db, env.SELFBENCH_EVAL_CREDENTIAL_KEY);
    const sandbox = await vault.credentials.create(
      orgId,
      { name: "Sandbox", kind: "e2b", auth: "api-key", value: "test-sandbox" },
      {},
    );
    const draft = {
      id: crypto.randomUUID(),
      tasks: [{ runId: "run-one", taskId: "task-one" }],
      models: [
        {
          catalogId: "anthropic/claude-sonnet-5-5",
          credentialId: account.id,
          harnesses: ["claude-code"],
        },
      ],
      sandbox: "e2b",
      sandboxCredentialId: sandbox.id,
    };
    const batches = `${site.base}/batches`;
    expect((await as(plain.secret, batches, draft)).status).toBe(400);
    expect((await as(other.secret, batches, draft)).status).toBe(400);
    const started = await as(opted.secret, batches, draft);
    if (started.status !== 202) throw Error(await started.text());
    const input = site.starts.at(-1);
    if (!input) throw Error("Missing run");
    expect(input.credentials?.subscriptionUserId).toBe(user.id);

    const resume = `${batches}/${draft.id}/resume`;
    expect((await as(plain.secret, resume, {})).status).toBe(403);
    expect((await as(other.secret, resume, {})).status).toBe(403);
    expect((await as(opted.secret, resume, {})).status).toBe(202);
    const run = initialEvaluation(input, "Claude");
    run.status = "running";
    run.blocked = {
      category: "infra",
      reason: "Docker Hub 429",
      blockedAt: run.createdAt,
      failedTrialIndex: 0,
      retryableGradingCount: 0,
      transient: true,
    };
    await saveEvaluation(site.artifacts, run);
    const unblock = `${site.base}/${input.id}/resume`;
    expect((await as(plain.secret, unblock, {})).status).toBe(403);
    expect((await as(other.secret, unblock, {})).status).toBe(403);
    expect((await as(opted.secret, unblock, {})).status).toBe(202);
  } finally {
    spy.mockRestore();
    await site.close();
  }
});

test("a deployment without subscriptions never tells a key to sign in again for them", async () => {
  const site = await evaluationServer();
  try {
    const { secret } = await site.apiKeys.create(site.user.id, { name: "plain", scope: "write" });
    const reply = await site.request(
      path,
      { headers: { authorization: `Bearer ${secret}` } },
      null,
    );
    expect(reply.status).toBe(404);
  } finally {
    await site.close();
  }
});
