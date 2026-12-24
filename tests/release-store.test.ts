import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createReleaseStore, currentOf, headOf } from "../src/db/releases.js";
import { releases } from "../src/db/schema.js";
import { RELEASE_SCHEMA_VERSION, type ReleasePayload } from "../src/public/release-types.js";
import { testDatabase } from "./support/site-fixture.js";

let database: Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async () => {
  database = await testDatabase();
});
afterAll(async () => {
  await database.close();
});

const line = { orgId: 7, githubRepoId: 70107786 };
const payload = (fullName: string, tasks: number): ReleasePayload => ({
  schemaVersion: RELEASE_SCHEMA_VERSION,
  repository: { id: line.githubRepoId, fullName },
  publisher: { login: "acme", kind: "org" },
  tasks,
  settings: [],
  frontier: [],
});
const release = (fullName: string, tasks: number, predecessorId?: string) => ({
  line,
  fullName,
  publisherLogin: "acme",
  ...(predecessorId ? { predecessorId } : {}),
  releasedBy: { id: 1, login: "priya" },
  hash: `hash-${tasks}`,
  payload: payload(fullName, tasks),
  detail: {},
});

test("the chain, not the clock, decides the current release, in the app and in public", async () => {
  // A clock that runs backwards: the successor gets an earlier timestamp than its predecessor.
  let clock = Date.parse("2026-09-23T12:00:10Z");
  const backwards = () => {
    clock -= 10_000;
    return new Date(clock);
  };
  const store = createReleaseStore(database.db, { now: backwards });
  const first = await store.insert(release("vercel/next.js", 10));
  const second = await store.insert(release("vercel/next.js", 12, first.id));
  const rows = await store.list(line);
  expect(headOf(rows)?.id).toBe(second.id);
  expect(currentOf(rows)?.id).toBe(second.id);
  expect((await store.currentLines()).map((entry) => entry.release.releaseId)).toEqual([second.id]);
  expect(
    (await store.currentLinesFor("vercel/next.js")).map((entry) => entry.release.releaseId),
  ).toEqual([second.id]);

  // A renamed repository: found by either name, shown only under the current one.
  const third = await store.insert(release("vercel/nextjs", 12, second.id));
  expect((await store.currentLinesFor("vercel/next.js")).length).toBe(0);
  expect(
    (await store.currentLinesFor("VERCEL/nextjs")).map((entry) => entry.release.releaseId),
  ).toEqual([third.id]);

  // Withdrawing the head: the public falls back along the chain; the head stays the anchor.
  await database.db
    .update(releases)
    .set({ withdrawnAt: new Date(), withdrawnByLogin: "marco" })
    .where(eq(releases.id, third.id));
  const after = await store.list(line);
  expect(headOf(after)?.id).toBe(third.id);
  expect(currentOf(after)?.id).toBe(second.id);
  expect(
    (await store.currentLinesFor("vercel/next.js")).map((entry) => entry.release.releaseId),
  ).toEqual([second.id]);
});

test("a release's results are read with the line that ran them, and nothing for no release", async () => {
  const store = createReleaseStore(database.db);
  const results = { '["sol","codex","high"]': { '["b","t"]': { pass: true, trialIndex: 0 } } };
  const row = await store.insert({
    ...release("acme/widgets", 3),
    line: { orgId: 7, githubRepoId: 42 },
    detail: {
      results,
      tasks: ['["b","t"]'],
      settingsDetail: {
        '["sol","codex","high"]': {
          routes: [{ evaluationId: "e", endpoint: "https://llm.corp.example/v1" }],
        },
      },
    },
  });
  expect(await store.releasedResults(row.id)).toEqual({
    line: { orgId: 7, githubRepoId: 42 },
    results,
    endpointHosts: ["llm.corp.example"],
    releasedAt: row.releasedAt,
  });
  expect(await store.releasedResults("00000000-0000-4000-8000-000000000000")).toBeUndefined();
});
