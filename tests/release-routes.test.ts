import { beforeEach, expect, test } from "bun:test";
import { full, names, run } from "./support/release-fixture.js";
import { type ReleaseServer, releaseServerPerTest } from "./support/release-server.js";

const PUBLIC = "/api/public/repos/vercel/next.js";
const suite = releaseServerPerTest(["sol", "terra", "luna"]);
let server: ReleaseServer;
beforeEach(() => {
  server = suite.server;
});

test("release routes need a session and membership; the public routes need neither", async () => {
  expect((await server.request(`${server.base}/preview`, {}, null)).status).toBe(401);
  expect((await server.request(`${server.base}/preview`, {}, 3)).status).toBe(404);
  expect((await server.request("/api/public/releases", {}, null)).status).toBe(200);
  const missing = await server.request("/api/public/repos/vercel/next.js", {}, null);
  expect(missing.status).toBe(404);
  // A miss is never cached, so the first release shows up at once.
  expect(missing.headers.get("cache-control")).toBe("no-store");
  expect(
    (await server.request("/api/public/releases", { method: "POST", body: "{}" }, null)).status,
  ).toBe(405);
});

test("a workspace the deployment does not list may not release a repository", async () => {
  delete process.env.SELFBENCH_RELEASE_GITHUB_IDS;
  expect((await server.request(`${server.base}/preview`)).status).toBe(403);
  expect((await server.request(server.base)).status).toBe(403);
});

test("a first release is published, and the public API serves only its payload", async () => {
  const preview = await server.preview();
  expect(preview.head).toBeNull();
  expect(preview.preview.published).toBeNull();
  expect(
    preview.preview.cohorts.current.rows.some((row: { published?: unknown }) => row.published),
  ).toBe(false);
  const response = await server.release({ settings: await server.allSettings() });
  expect(response.status).toBe(201);
  const { release } = await response.json();
  expect(release).toMatchObject({ releasedBy: "priya", tasks: 3, settings: 3 });

  const listed = await (await server.request("/api/public/releases", {}, null)).json();
  expect(listed.lines).toHaveLength(1);
  const served = listed.lines[0].release;
  expect(served).toMatchObject({
    releaseId: release.id,
    tasks: 3,
    repository: { id: 70107786, fullName: "vercel/next.js", stars: 137842 },
    publisher: { login: "acme", kind: "org" },
  });
  const text = JSON.stringify(listed);
  for (const hidden of [
    "priya",
    "gen",
    "candidate",
    "token",
    "hash",
    "detail",
    server.credentialId,
  ])
    expect(text).not.toContain(hidden);
  const page = await server.request("/api/public/repos/VERCEL/Next.js", {}, null);
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=10");
});

test("releasing the same results again writes no row", async () => {
  const settings = await server.allSettings();
  expect((await server.release({ settings })).status).toBe(201);
  server.github.stars += 10;
  const again = await server.release({ settings });
  expect(again.status).toBe(200);
  expect((await again.json()).unchanged).toBe(true);
  expect(await server.releases.list(server.line)).toHaveLength(1);
  const view = await server.preview();
  expect(view.resultsSiteUrl).toBe("https://selfbench.example");
});

test("a publish never undoes an unpublish that finished while it ran", async () => {
  expect((await server.release()).status).toBe(201);
  server.github.onLookup = async () => {
    delete server.github.onLookup;
    await server.releases.withdrawLine(server.line, "marco");
  };
  const response = await server.release();
  expect(response.status).toBe(409);
  expect((await response.json()).current).toBeNull();
  expect((await server.request(PUBLIC, {}, null)).status).toBe(404);
});

test("a stale head or changed results answer 409 with a fresh preview", async () => {
  const settings = await server.allSettings();
  const stale = await server.preview();
  expect((await server.release({ settings }, 2)).status).toBe(201);
  const race = await server.release({
    settings,
    head: stale.head?.id ?? null,
    fingerprint: stale.preview.fingerprint,
  });
  expect(race.status).toBe(409);
  const body = await race.json();
  expect(body.error).toContain("marco published");
  expect(body.head.releasedBy).toBe("marco");

  const before = await server.preview();
  await server.save(full("sol", ["t1"], { createdAt: "2026-09-03T00:00:00Z" }));
  const changed = await server.release({
    settings,
    head: before.head.id,
    fingerprint: before.preview.fingerprint,
  });
  expect(changed.status).toBe(409);
  expect((await changed.json()).error).toContain("changed since you opened this");
});

test("stars changing between preview and release is not a mismatch", async () => {
  const view = await server.preview();
  server.github.stars = 1;
  const response = await server.request(server.base, {
    method: "POST",
    body: JSON.stringify({
      settings: await server.allSettings(),
      head: null,
      fingerprint: view.preview.fingerprint,
    }),
  });
  expect(response.status).toBe(201);
});

test("two first releases at once: exactly one wins", async () => {
  const settings = await server.allSettings();
  const view = await server.preview();
  const body = JSON.stringify({ settings, head: null, fingerprint: view.preview.fingerprint });
  const results = await Promise.all([
    server.request(server.base, { method: "POST", body }),
    server.request(server.base, { method: "POST", body }, 2),
  ]);
  const statuses = results.map((result) => result.status).sort();
  // The loser either sees the winner as head (409) or, if it read after the insert, the
  // identical results (200, no row). Never two rows.
  expect(statuses[0]).toBe(201);
  expect([200, 409]).toContain(statuses[1] ?? 0);
  expect(await server.releases.list(server.line)).toHaveLength(1);
});

test("a repository that turned private or vanished cannot be released", async () => {
  const settings = await server.allSettings();
  server.github.private = true;
  const refused = await server.release({ settings });
  expect(refused.status).toBe(400);
  expect((await refused.json()).error).toContain("public repositories");
  server.github.private = false;
  server.github.gone = true;
  expect((await server.release({ settings })).status).toBe(400);
});

/** The public release's settings by model label. */
async function publicScores(): Promise<Record<string, { passed: number; tasks: number }>> {
  const page = await (await server.request(PUBLIC, {}, null)).json();
  return Object.fromEntries(
    page.lines[0].release.settings.map((setting: { model: { label: string } }) => [
      setting.model.label,
      setting,
    ]),
  );
}

type Row = {
  key: string;
  label: string;
  published?: { passed: number };
  next?: { passed: number };
  changed: boolean;
};
const rowsOf = async (): Promise<Row[]> => (await server.preview()).preview.cohorts.published.rows;
const keyOf = (rows: Row[], label: string) => rows.find((row) => row.label === label)?.key ?? "";

test("an empty selection is refused", async () => {
  expect((await server.release({ settings: [] })).status).toBe(400);
});

test("a re-run changes nothing public until its row is updated", async () => {
  expect((await server.release()).status).toBe(201);
  await server.save(
    run({ model: "sol", results: { t1: 0, t2: 0, t3: 0 }, createdAt: "2026-09-03T00:00:00Z" }),
  );
  await server.save(full("luna-2", names(1, 3)));
  expect((await publicScores()).SOL).toMatchObject({ passed: 3, tasks: 3 });
  expect(Object.keys(await publicScores())).not.toContain("LUNA-2");

  const rows = await rowsOf();
  expect(rows.find((row) => row.label === "SOL")).toMatchObject({
    published: { passed: 3 },
    next: { passed: 0 },
    changed: true,
  });
  expect(rows.find((row) => row.label === "TERRA")?.changed).toBe(false);
  expect(rows.find((row) => row.label === "LUNA-2")?.published).toBeUndefined();

  // Publishing the same rows keeps every score the public has.
  const published = rows.filter((row) => row.published).map((row) => row.key);
  const same = await (await server.release({ settings: published })).json();
  expect(same.unchanged).toBe(true);
  // Adding the new setting leaves the re-run one as it was.
  const added = [...published, keyOf(rows, "LUNA-2")];
  expect((await server.release({ settings: added })).status).toBe(201);
  expect((await publicScores()).SOL).toMatchObject({ passed: 3 });
  expect((await publicScores())["LUNA-2"]).toMatchObject({ passed: 3 });
  // Updating it takes the new score; dropping one takes it off.
  const kept = added.filter((key) => key !== keyOf(rows, "TERRA"));
  expect((await server.release({ settings: kept, update: [keyOf(rows, "SOL")] })).status).toBe(201);
  const scores = await publicScores();
  expect(scores.SOL).toMatchObject({ passed: 0, tasks: 3 });
  expect(Object.keys(scores).sort()).toEqual(["LUNA", "LUNA-2", "SOL"]);
});

test("new approved tasks join only when the publisher scores on them", async () => {
  expect((await server.release()).status).toBe(201);
  await server.approve(["t4"]);
  await server.save(full("sol", ["t4"]));
  const view = await server.preview();
  expect(view.preview.cohorts.published.tasks).toBe(3);
  expect(view.preview.cohorts.current.tasks).toBe(4);
  expect((await (await server.release()).json()).unchanged).toBe(true);
  expect((await server.release({ tasks: "current" })).status).toBe(201);
  const scores = await publicScores();
  expect(scores.SOL).toMatchObject({ passed: 4, tasks: 4 });
  // The others never ran t4, so they are not ranked on the new cohort.
  expect(Object.keys(scores)).toEqual(["SOL"]);
});

test("unpublishing takes the page down, and the next publish starts from nothing", async () => {
  expect((await server.unpublish()).status).toBe(404);
  await server.release();
  await server.approve(["t4"]);
  await server.save(full("sol", ["t4"]));
  await server.release({ tasks: "current" });
  expect((await server.unpublish()).status).toBe(200);
  // Each publish and the unpublish name what changed, for search engines to be told.
  expect(server.changes.at(-1)).toEqual({ fullName: "vercel/next.js", publisher: "acme" });
  expect(server.changes).toHaveLength(3);
  expect((await server.request(PUBLIC, {}, null)).status).toBe(404);
  const view = await server.preview();
  expect(view.current).toBeNull();
  expect(view.preview.published).toBeNull();
  expect((await server.release()).status).toBe(201);
});

test("disconnecting keeps the release public; a reconnect starts from nothing", async () => {
  expect((await server.release({ settings: await server.allSettings() })).status).toBe(201);
  await server.disconnect();
  expect((await server.request("/api/public/repos/vercel/next.js", {}, null)).status).toBe(200);
  expect((await server.request(`${server.base}/preview`)).status).toBe(404);
  await server.reconnect();
  const view = await server.preview();
  // What is public stays listed, with no results behind it now.
  expect(view.current).not.toBeNull();
  expect(view.preview.cohorts.published.rows.map((row: { next?: unknown }) => row.next)).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});

test("mutations need the site's own origin", async () => {
  const response = await server.request(server.base, {
    method: "POST",
    body: "{}",
    headers: { origin: "https://evil.example" },
  });
  expect(response.status).toBe(403);
});

test("a partial score is kept privately but omitted from the public release", async () => {
  await server.save(full("partial", ["t1"]));
  expect((await server.release()).status).toBe(201);
  expect((await publicScores()).PARTIAL).toBeUndefined();
  const view = await server.preview();
  const partial = view.preview.cohorts.published.rows.find(
    (row: { label: string }) => row.label === "PARTIAL",
  );
  expect(partial.published).toMatchObject({ tasks: 3, graded: 1, passed: 1, hidden: true });
});

test("release changes apply only on the preview the CLI confirmed", async () => {
  const { preview } = await server.preview();
  const selection = { exact: [], add: [], remove: [], update: [], all: true, updateAll: false };
  const body = JSON.stringify({
    head: null,
    fingerprint: preview.fingerprint,
    tasks: "current",
    selection,
  });
  const publish = () => server.request(server.base, { method: "POST", body });
  expect((await publish()).status).toBe(201);
  expect((await publish()).status).toBe(409);
});
