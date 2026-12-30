import { expect, test } from "bun:test";
import { evaluationServer } from "./support/evaluation-fixture.js";
import { memoryVault } from "./support/evaluation-vault.js";

test("organization credentials are shared by members, isolated per organization and admin-managed", async () => {
  const vault = memoryVault();
  const site = await evaluationServer(vault);
  const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
  const draft = {
    name: "Shared Model",
    kind: "openai" as const,
    auth: "api-key" as const,
    value: "sk-mock-shared-secret",
  };
  try {
    const tenant = (await site.users.orgsFor(site.user.id))[0];
    if (!tenant) throw new Error("Missing tenant");
    await vault.credentials.create(tenant.id + 100, { ...draft, name: "Other Org Key" }, {});
    expect((await (await site.request("/api/orgs/avyay/credentials")).json()).credentials).toEqual(
      [],
    );
    expect((await site.request("/api/orgs/avyay/credentials", {}, null)).status).toBe(401);
    expect((await site.request("/api/orgs/avyay/credentials", {}, 2)).status).toBe(404);
    expect(
      (
        await site.request("/api/orgs/avyay/credentials", {
          ...post(draft),
          headers: { origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);
    const created = await site.request("/api/orgs/avyay/credentials", post(draft));
    expect(created.status).toBe(201);
    const credential = await created.json();
    expect(JSON.stringify(credential)).not.toContain(draft.value);
    const list = await (await site.request("/api/orgs/avyay/credentials")).json();
    expect(list.canManage).toBe(true);
    expect(list.credentials.map((item: { id: string }) => item.id)).toEqual([credential.id]);
    expect((await vault.credentials.list(tenant.id + 100)).map((item) => item.name)).toEqual([
      "Other Org Key",
    ]);
    const team = { githubId: 20, login: "team", role: "admin" as const };
    await site.users.upsert({
      githubId: 1,
      login: "avyay",
      token: "github-secret",
      scopes: "repo",
      orgs: [team],
    });
    await site.users.upsert({
      githubId: 2,
      login: "outsider",
      token: "other-secret",
      scopes: "repo",
      orgs: [{ ...team, role: "member" }],
    });
    const teamCredential = await (
      await site.request("/api/orgs/team/credentials", post(draft))
    ).json();
    const member = await (await site.request("/api/orgs/team/credentials", {}, 2)).json();
    expect(member.credentials.map((item: { id: string }) => item.id)).toEqual([teamCredential.id]);
    expect(member.canManage).toBe(false);
    expect((await site.request("/api/orgs/team/credentials", post(draft), 2)).status).toBe(403);
    expect(
      (await site.request(`/api/orgs/team/credentials/${teamCredential.id}/delete`, post({}), 2))
        .status,
    ).toBe(403);
    expect(
      (await site.request(`/api/orgs/team/credentials/${credential.id}/delete`, post({}))).status,
    ).toBe(400);
    expect(
      (await site.request(`/api/orgs/team/credentials/${teamCredential.id}/delete`, post({})))
        .status,
    ).toBe(200);
    expect(
      (await (await site.request("/api/orgs/avyay/credentials")).json()).credentials,
    ).toHaveLength(1);
  } finally {
    await site.close();
  }
});

test("updating an API key preserves identity, metadata, and the old secret on rejection", async () => {
  const vault = memoryVault();
  const site = await evaluationServer(vault);
  const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
  const team = { githubId: 20, login: "team", role: "admin" as const };
  try {
    await site.users.upsert({
      githubId: 1,
      login: "avyay",
      token: "github-secret",
      scopes: "repo",
      orgs: [team],
    });
    await site.users.upsert({
      githubId: 2,
      login: "outsider",
      token: "other-secret",
      scopes: "repo",
      orgs: [{ ...team, role: "member" }],
    });
    const org = (await site.users.orgsFor(site.user.id)).find((item) => item.login === "team");
    if (!org) throw new Error("Missing team");
    const old = "sk-proj-abcdefghijklmnop1111";
    const next = "sk-proj-abcdefghijklmnop2222";
    const saved = await vault.credentials.create(
      org.id,
      { name: "Shared", kind: "openai", auth: "api-key", value: old, maxSandboxes: 8 },
      {},
    );
    const url = `/api/orgs/team/credentials/${saved.id}/update`;
    expect((await site.request(url, post({ value: next }), 2)).status).toBe(403);
    expect(
      (await site.request(`/api/orgs/avyay/credentials/${saved.id}/update`, post({ value: next })))
        .status,
    ).toBe(400);
    expect((await site.request(url, post({ value: "bad" }))).status).toBe(400);
    expect(await vault.credentials.secret(org.id, saved.id)).toEqual({ value: old });
    expect(await vault.credentials.find(org.id, saved.id)).toEqual(saved);
    const modal = await vault.credentials.create(
      org.id,
      { name: "Modal", kind: "modal", auth: "api-key", tokenId: "old-id", value: "old-secret" },
      {},
    );
    const modalUrl = `/api/orgs/team/credentials/${modal.id}/update`;
    expect((await site.request(modalUrl, post({ value: "new-secret" }))).status).toBe(400);
    expect(await vault.credentials.secret(org.id, modal.id)).toEqual({
      tokenId: "old-id",
      value: "old-secret",
    });
    expect(
      (await site.request(modalUrl, post({ value: "new-secret", tokenId: "new-id" }))).status,
    ).toBe(200);
    expect(await vault.credentials.secret(org.id, modal.id)).toEqual({
      tokenId: "new-id",
      value: "new-secret",
    });
    const response = await site.request(url, post({ value: next }));
    expect(response.status).toBe(200);
    const updated = await response.json();
    expect(updated).toMatchObject({ ...saved, last4: "2222" });
    expect(updated.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(updated)).not.toContain(next);
    expect(await vault.credentials.secret(org.id, saved.id)).toEqual({ value: next });
  } finally {
    await site.close();
  }
});
