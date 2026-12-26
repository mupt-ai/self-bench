import { afterEach, expect, test } from "bun:test";
import { createRepoStore, docsDatasetName } from "../../src/db/repos.js";
import { createUserStore } from "../../src/db/users.js";
import { signedIn } from "../support/sign-in.js";
import {
  fakeGitHub,
  startAuthServer,
  testAuthConfig,
  testDatabase,
} from "../support/site-fixture.js";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

test("lists authored evals separately from Documentation Review backing datasets", async () => {
  const hub = fakeGitHub({ orgs: [], repos: [{ full_name: "avyay/x" }] });
  const site = await startAuthServer({ config: testAuthConfig, fetchImpl: hub.fetch });
  cleanup = site.stop;
  const headers = await signedIn(site);
  const workspace = "/api/orgs/avyay";
  const source = `${workspace}/repos/avyay/x`;
  const post = (leaf: string, body: unknown) =>
    site.request(`${workspace}/${leaf}`, { method: "POST", headers, body: JSON.stringify(body) });
  const get = async (leaf: string) => {
    const response = await site.request(`${workspace}/${leaf}`, { headers });
    expect(response.status).toBe(200);
    return response.json();
  };
  expect((await post("repos", { fullName: "avyay/x" })).status).toBe(201);
  const docsResponse = await post("repos", { fullName: "avyay/x", list: "docs-checks" });
  expect(docsResponse.status).toBe(201);
  const {
    repo: { docsDataset },
  } = (await docsResponse.json()) as { repo: { docsDataset: string } };
  expect(docsDataset).toMatch(/^evals\/docs-[a-f0-9]{20}$/);

  const makeDocs = await post("evals", { name: docsDataset.split("/")[1] });
  expect(makeDocs.status).toBe(201);
  const docsEval = { fullName: docsDataset, kind: "eval", evalPurpose: "documentation-review" };
  expect(await makeDocs.json()).toMatchObject({ repo: docsEval });
  const makeCustom = await post("evals", { name: "docs-abcdef0123456789abcd" });
  expect(makeCustom.status).toBe(201);
  const custom = { fullName: "evals/docs-abcdef0123456789abcd", evalPurpose: "custom" };
  expect(await get("evals")).toMatchObject({ repos: [custom] });
  expect(await get("repos")).toMatchObject({
    repos: [
      custom,
      docsEval,
      { fullName: "avyay/x", prBenchmark: true, docsCheck: true, docsDataset },
    ],
  });

  expect(
    (await site.request(`${source}?list=docs-checks`, { method: "DELETE", headers })).status,
  ).toBe(200);
  expect(await get("evals")).toMatchObject({ repos: [custom] });
  expect(await get(`repos/${docsDataset}`)).toMatchObject({ repo: docsEval });
});

test("a reconnected Documentation Review source recovers its legacy dataset in place", async () => {
  const database = await testDatabase();
  cleanup = database.close;
  const users = createUserStore(database.db, { secret: testAuthConfig.sessionSecret });
  const user = await users.upsert({
    githubId: 3,
    login: "legacy-docs",
    token: "t",
    scopes: "",
    orgs: [],
  });
  const [org] = await users.orgsFor(user.id);
  if (!org) throw new Error("workspace missing");
  const store = createRepoStore(database.db);
  const githubId = 400;
  const name = docsDatasetName(org.id, githubId);
  const legacy = await store.createEval({
    orgId: org.id,
    slug: name.slice("evals/".length),
    createdBy: user.id,
  });
  expect(legacy?.evalPurpose).toBe("custom");
  await store.connect({
    orgId: org.id,
    githubId,
    fullName: "legacy/docs-renamed",
    defaultBranch: "main",
    private: false,
    connectedBy: user.id,
    list: "docs-checks",
  });
  expect(await store.find(org.id, name)).toMatchObject({
    id: legacy?.id,
    evalPurpose: "documentation-review",
  });
  expect(await store.disconnect(org.id, "legacy/docs-renamed", "docs-checks")).toBe(true);
  expect(await store.list(org.id)).toMatchObject([
    { id: legacy?.id, evalPurpose: "documentation-review" },
  ]);
});

test.each(["reuse", "disconnect"] as const)(
  "%s preserves the identity of an unmarked dataset linked to an already connected source",
  async (operation) => {
    const database = await testDatabase();
    cleanup = database.close;
    const users = createUserStore(database.db, { secret: testAuthConfig.sessionSecret });
    const user = await users.upsert({
      githubId: 4,
      login: "legacy-docs",
      token: "t",
      scopes: "",
      orgs: [],
    });
    const [org] = await users.orgsFor(user.id);
    if (!org) throw new Error("workspace missing");
    const store = createRepoStore(database.db);
    const githubId = 500;
    const source = "legacy/already-connected";
    await store.connect({
      orgId: org.id,
      githubId,
      fullName: source,
      defaultBranch: "main",
      private: false,
      connectedBy: user.id,
      list: "docs-checks",
    });
    const name = docsDatasetName(org.id, githubId);
    const input = { orgId: org.id, slug: name.slice("evals/".length), createdBy: user.id };
    const original = await store.createEval(input);
    expect(original?.evalPurpose).toBe("custom");
    if (operation === "reuse") {
      expect(await store.createEval({ ...input, docsEval: true })).toBeUndefined();
    } else {
      expect(await store.disconnect(org.id, source, "docs-checks")).toBe(true);
      expect(await store.find(org.id, source)).toBeUndefined();
    }
    expect(await store.find(org.id, name)).toMatchObject({
      id: original?.id,
      evalPurpose: "documentation-review",
    });
  },
);
