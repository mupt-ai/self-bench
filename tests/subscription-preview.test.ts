import { expect, test } from "bun:test";
import { evaluationServer } from "./support/evaluation-fixture.js";

test("preview keeps multiple Claude and Codex labels separate by user and workspace", async () => {
  const site = await evaluationServer(undefined, {}, { SELFBENCH_SUBSCRIPTION_PREVIEW: "true" });
  try {
    for (const githubId of [1, 2])
      await site.users.upsert({
        githubId,
        login: githubId === 1 ? "avyay" : "outsider",
        token: githubId === 1 ? "github-secret" : "other-secret",
        scopes: "repo",
        orgs: [{ githubId: 20, login: "team", role: "member" }],
      });
    const path = "/api/orgs/team/subscription-preview";
    const shared = await (await site.request("/api/orgs/team/credentials")).json();
    expect(shared.subscriptionPreview).toBeTrue();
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
    const post = (body: object, id = 1) =>
      site.request(path, { method: "POST", body: JSON.stringify(body) }, id);
    for (const provider of ["Codex", "Claude Code"])
      for (const name of ["Personal", "Work"])
        expect((await post({ provider, name })).status).toBe(200);
    const rows = await (await site.request(path)).json();
    expect(rows).toHaveLength(4);
    expect(await (await site.request(path, {}, 2)).json()).toEqual([]);
    expect(await (await site.request(path.replace("team", "avyay"))).json()).toEqual([]);
    expect((await post({ remove: rows[1].id }, 2)).status).toBe(404);
    expect((await post({ provider: "Codex", name: "work" })).status).toBe(409);
    expect((await post({ provider: "Codex", name: "Third", token: "synthetic" })).status).toBe(400);
    expect(await (await post({ remove: rows[1].id })).json()).toEqual([rows[0], rows[2], rows[3]]);
  } finally {
    await site.close();
  }
});

test("subscription preview routes and capability are off by default", async () => {
  const site = await evaluationServer();
  try {
    expect((await site.request("/api/orgs/avyay/subscription-preview")).status).toBe(404);
    expect(await (await site.request("/api/orgs/avyay/credentials")).json()).not.toHaveProperty(
      "subscriptionPreview",
    );
  } finally {
    await site.close();
  }
});
