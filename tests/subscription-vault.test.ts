import { expect, spyOn, test } from "bun:test";
import { evaluationRecords, orgMembers } from "../src/db/schema.js";
import { createVault } from "../src/db/vault.js";
import { createWorkspaceStore } from "../src/db/workspaces.js";
import { credentialExecution } from "../src/evaluation/execution.js";
import { accounts } from "../src/gateway/subscriptions/accounts.js";
import {
  credentialedInput,
  evaluationEnv,
  evaluationServer,
} from "./support/evaluation-fixture.js";

import { memoryVault } from "./support/evaluation-vault.js";

const path = "/api/orgs/avyay/subscriptions";
const claude = "anthropic_claude_code";
const codex = "openai_codex";
const env = { ...evaluationEnv, SELFBENCH_SUBSCRIPTIONS: "embedded" };
function scripted(origin: string) {
  const original = globalThis.fetch;
  const queue: (Response | Promise<Response>)[] = [];
  const requests: string[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === origin) return original(input, init);
    requests.push(url.pathname);
    const reply = queue.shift();
    if (!reply) throw Error("Unscripted provider request");
    return reply;
  }) as typeof fetch);
  return { queue, requests, restore: () => spy.mockRestore() };
}
function tokens(id: string, expires = 3600, email = id) {
  const payload = Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: id } }),
  ).toString("base64url");
  return Response.json({
    access_token: `secret-access-${id}`,
    refresh_token: `secret-refresh-${id}`,
    expires_in: expires,
    id_token: `a.${payload}.z`,
    account: { email_address: `${email}@private.test` },
  });
}

test("embedded Claude: sealed per-member accounts, one exchange, serialized rotation and disconnect", async () => {
  const site = await evaluationServer(undefined, {}, env);
  const script = scripted(site.origin);
  const post = (body: unknown, user = 1) =>
    site.request(path, { method: "POST", body: JSON.stringify(body) }, user);
  try {
    const { db, user, outsider } = site;
    const orgId = site.repo.orgId;
    await db
      .insert(orgMembers)
      .values({ orgId, userId: outsider.id, role: "member", source: "invite" });
    const owner = { orgId, userId: user.id };
    const open = () => accounts(createVault(db, env.SELFBENCH_EVAL_CREDENTIAL_KEY), owner);
    expect((await site.request(path, {}, null)).status).toBe(401);
    expect(
      (
        await site.request(path, {
          method: "POST",
          headers: { origin: "https://wrong.test" },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect((await post({ state: "old", code: "old" })).status).toBe(400);
    const writer = await site.apiKeys.create(user.id, { name: "w", scope: "write" });
    expect(
      (await site.request(path, { headers: { authorization: `Bearer ${writer.secret}` } }, null))
        .ok,
    ).toBeFalse();
    expect((await post({ kind: claude, name: "Work", state: "forged" })).status).toBe(400);
    const begin = async (name: string, who = 1) => {
      const start = await (await post({ kind: claude, name }, who)).json();
      expect(Object.keys(start).sort()).toEqual(["attempt", "authorization"]);
      expect(start.authorization.type).toBe("authorization_code");
      const state = new URL(start.authorization.url).searchParams.get("state");
      return { attempt: start.attempt, code: `approval#${state}` };
    };
    const cancelled = await begin("Cancel");
    expect((await post({ cancel: cancelled.attempt })).ok).toBeTrue();
    expect((await post(cancelled)).status).toBe(403);
    const a = await begin("Work");
    expect((await post(a, 2)).status).toBe(403);
    script.queue.push(tokens("one", 30));
    const replies = await Promise.all([post(a), post(a)]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 403]);
    expect(script.requests).toHaveLength(1);
    script.queue.push(tokens("two"));
    expect(await (await post(await begin("Personal"))).json()).toEqual({ status: "connected" });
    const list = await (await site.request(path)).json();
    expect(list.map((row: { name: string }) => row.name)).toEqual(["Work", "Personal"]);
    expect(await (await site.request(path, {}, 2)).json()).toEqual([]);
    const visible = await (await site.request("/api/orgs/avyay/credentials")).json();
    expect(visible.privateAccounts).toEqual(list);
    expect(visible.credentials).toEqual([]);
    expect(JSON.stringify(visible)).not.toMatch(
      /secret-access|secret-refresh|private\.test|code_verifier/,
    );
    const rows = await db.select().from(evaluationRecords);
    expect(rows.filter((r) => r.path.includes("/subscriptions/account/"))).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toMatch(
      /secret-access|secret-refresh|private\.test|Personal|Work/,
    );
    script.queue.push(tokens("rotated", 3600, "one"));
    const rotated = await Promise.all([open().current(list[0].id), open().current(list[0].id)]);
    expect(rotated.map((c) => c.refreshToken)).toEqual([
      "secret-refresh-rotated",
      "secret-refresh-rotated",
    ]);
    expect(script.requests).toHaveLength(3);
    expect((await open().current(list[1].id)).accessToken).toBe("secret-access-two");
    expect((await post({ remove: list[0].id }, 2)).status).toBe(403);
    expect(await (await post({ remove: list[0].id })).json()).toEqual([list[1]]);
    await expect(open().current(list[0].id)).rejects.toThrow();
    script.queue.push(tokens("other"));
    expect((await post(await begin("Other", 2), 2)).ok).toBeTrue();
    const spaces = createWorkspaceStore(db);
    expect(await spaces.removeMember(orgId, outsider.login)).toBeTrue();
    expect((await site.request(path, {}, 2)).status).toBe(404);
    await db
      .insert(orgMembers)
      .values({ orgId, userId: outsider.id, role: "member", source: "invite" });
    expect(await (await site.request(path, {}, 2)).json()).toEqual([]);
    expect(await open().list()).toEqual([list[1]]);
    // A transient rollback between the secret and index writes must not redeem the code twice.
    const { memberRecords } = createVault(db, env.SELFBENCH_EVAL_CREDENTIAL_KEY);
    if (!memberRecords) throw Error("Missing member storage");
    let writes = 0;
    const flaky = accounts(
      {
        memberRecords: (member, use) =>
          memberRecords(member, (records) =>
            use({
              ...records,
              write: async (path, value, version) => {
                if (path === "subscriptions/index" && ++writes === 1)
                  throw Error("transaction aborted");
                return records.write(path, value, version);
              },
            }),
          ),
      },
      owner,
    );
    const last = await begin("Retry");
    const calls = script.requests.length;
    script.queue.push(tokens("retry"));
    expect(await flaky.finish(last.attempt, last.code)).toEqual({ status: "connected" });
    expect(script.requests).toHaveLength(calls + 1);
    expect(writes).toBe(2);
    const delayed = await begin("Delayed");
    const approval = Promise.withResolvers<Response>();
    script.queue.push(approval.promise);
    const exchange = post(delayed);
    while (script.queue.length) await Bun.sleep(5);
    try {
      expect((await open().current(last.attempt)).accessToken).toBe("secret-access-retry");
      expect((await post({ kind: claude, name: "Overlap" })).status).toBe(403);
      expect((await post({ cancel: delayed.attempt })).ok).toBeTrue();
    } finally {
      approval.resolve(tokens("delayed"));
    }
    expect((await exchange).status).toBe(403);
    await expect(open().current(delayed.attempt)).rejects.toThrow();
    expect((await open().current(last.attempt)).accessToken).toBe("secret-access-retry");
  } finally {
    script.restore();
    await site.close();
  }
});

test("embedded Codex: device secret stays sealed, polling respects slowdown and expired attempts", async () => {
  const site = await evaluationServer(undefined, {}, env);
  const script = scripted(site.origin);
  const post = (body: unknown) =>
    site.request(path, { method: "POST", body: JSON.stringify(body) });
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    for (const name of ["Home", "Office"]) {
      script.queue.push(
        Response.json({
          device_auth_id: "private-device-id",
          user_code: "public-code",
          interval: 2,
          expires_in: 60,
        }),
      );
      const start = await (await post({ kind: codex, name })).json();
      expect(start.authorization.code).toBe("public-code");
      expect(JSON.stringify(start)).not.toContain("private-device-id");
      const poll = { attempt: start.attempt };
      expect(await (await post(poll)).json()).toEqual({ status: "pending", retryAfter: 2 });
      now += 2000;
      script.queue.push(Response.json({}, { status: 503 }));
      expect(await (await post(poll)).json()).toEqual({ status: "pending", retryAfter: 5 });
      now += 5000;
      script.queue.push(Response.json({ error: "slow_down" }, { status: 403 }));
      expect(await (await post(poll)).json()).toEqual({ status: "pending", retryAfter: 7 });
      now += 7000;
      script.queue.push(
        Response.json({ error: { code: "deviceauth_authorization_pending" } }, { status: 403 }),
      );
      expect(await (await post(poll)).json()).toEqual({ status: "pending", retryAfter: 7 });
      now += 7000;
      script.queue.push(
        Response.json({ authorization_code: "only-on-server", code_verifier: "private-verifier" }),
        tokens(name),
      );
      expect(await (await post(poll)).json()).toEqual({ status: "connected" });
      now += 65000;
      expect(await (await post(poll)).json()).toEqual({ status: "connected" });
      now -= 65000;
    }
    expect(await (await site.request(path)).json()).toHaveLength(2);
    script.queue.push(
      Response.json({ device_auth_id: "private", user_code: "code", interval: 1, expires_in: 60 }),
    );
    const { attempt } = await (await post({ kind: codex, name: "Expired" })).json();
    now += 65000;
    expect(await (await post({ attempt })).json()).toEqual({ status: "expired" });
    expect(script.requests).toHaveLength(13);
    script.queue.push(
      Response.json({ device_auth_id: "private", user_code: "code", interval: 1, expires_in: 600 }),
    );
    const slow = await (await post({ kind: codex, name: "Slow" })).json();
    now += 1000;
    const reply = Promise.withResolvers<Response>();
    script.queue.push(reply.promise);
    const poll = { attempt: slow.attempt };
    const first = post(poll);
    while (script.queue.length) await Bun.sleep(5);
    try {
      now += 121000;
      expect(await (await post(poll)).json()).toEqual({ status: "expired" });
      expect(script.requests).toHaveLength(15);
    } finally {
      reply.resolve(Response.json({}, { status: 503 }));
    }
    expect((await first).status).toBe(403);
  } finally {
    clock.mockRestore();
    script.restore();
    await site.close();
  }
});

test("a retired private run cannot fall back to a valid workspace key", async () => {
  const vault = memoryVault();
  const input = await credentialedInput(vault, (draft) => {
    if (draft.credentials) draft.credentials.subscriptionUserId = 1;
  });
  await expect(credentialExecution(input, "/tmp", env, vault, "codex")).rejects.toThrow(
    "Private subscription unavailable",
  );
});
