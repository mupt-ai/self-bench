import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { createGroupStore } from "../src/db/groups.js";
import { saveEvaluation } from "../src/evaluation/store.js";
import {
  create,
  fixture,
  group,
  groupRun,
  groupSuite,
  isPrivate,
  json,
  request,
} from "./support/group-fixture.js";

groupSuite();

test("a group is created from connected repositories and runs on all their tasks", async () => {
  expect((await create()).status).toBe(201);
  const listed = await json<{ groups: { slug: string; tasks: number }[] }>("/api/orgs/acme/groups");
  expect(listed.groups).toMatchObject([{ slug: "python-web", tasks: 4 }]);
  const options = await json<{ tasks: { taskId: string; repository: string }[] }>(
    "/api/orgs/acme/groups/python-web/evaluations/options",
  );
  expect(options.tasks.map((task) => `${task.repository}:${task.taskId}`).sort()).toEqual([
    "django/django:t1",
    "django/django:t2",
    "pallets/flask:t1",
    "pallets/flask:t2",
  ]);
  const unknown = await request("/api/orgs/acme/groups", {
    method: "POST",
    body: JSON.stringify({ ...group, slug: "other", repositoryIds: [11, 99] }),
  });
  expect(unknown.status).toBe(400);
  expect((await create()).status).toBe(409);
});

test("a group's release scores its own runs over the group and on each repository", async () => {
  await create();
  const groupId =
    (await createGroupStore(fixture.database.db).find(fixture.orgId, "python-web"))?.id ?? 0;
  await saveEvaluation(
    fixture.artifacts,
    groupRun({ groupId }, "sol", { 11: ["t1", "t2"], 22: ["t1"] }),
  );
  const base = "/api/orgs/acme/groups/python-web/releases";
  const view = await json<{
    preview: { fingerprint: string; cohorts: { current: { rows: { key: string }[] } } };
  }>(`${base}/preview`);
  expect(view.preview.cohorts.current.rows).toHaveLength(1);
  const body = {
    settings: view.preview.cohorts.current.rows.map((setting) => setting.key),
    head: null,
    fingerprint: view.preview.fingerprint,
  };
  // Only public repositories' groups can be released.
  isPrivate[22] = true;
  const refused = await request(base, { method: "POST", body: JSON.stringify(body) });
  expect(refused.status).toBe(400);
  expect((await refused.json()).error).toContain("django/django is private");
  isPrivate[22] = false;
  expect((await request(base, { method: "POST", body: JSON.stringify(body) })).status).toBe(201);

  const page = await request("/api/public/groups/acme/python-web");
  expect(page.status).toBe(200);
  const { group: shown } = await page.json();
  expect(shown).toMatchObject({ name: "Python Web", tasks: 4 });
  expect(shown.settings[0]).toMatchObject({ passed: 3, tasks: 4, accuracy: 75 });
  const scores = shown.members.map(
    (member: {
      repository: { fullName: string };
      scores: Record<string, { accuracy: number }>;
    }) => [member.repository.fullName, Object.values(member.scores)[0]?.accuracy],
  );
  expect(scores).toEqual([
    ["pallets/flask", 100],
    ["django/django", 50],
  ]);
  const directory = await (await request("/api/public/results")).json();
  expect(directory.groups).toMatchObject([{ slug: "python-web" }]);

  // Deleting the group takes its page down too: nothing would be left to withdraw it from.
  expect((await request("/api/orgs/acme/groups/python-web", { method: "DELETE" })).status).toBe(
    200,
  );
  expect((await request("/api/public/groups/acme/python-web")).status).toBe(404);
});

test("a group with a disconnected member cannot be released", async () => {
  await request("/api/orgs/acme/groups", {
    method: "POST",
    body: JSON.stringify({ ...group, repositoryIds: [11, 22] }),
  });
  // A member that is no longer connected: the group still names it.
  await fixture.database.db.execute(
    sql`update repository_groups set repository_ids = '[11, 22, 33]'::jsonb`,
  );
  const base = "/api/orgs/acme/groups/python-web/releases";
  const view = await json<{ head: null; preview: { fingerprint: string } }>(`${base}/preview`);
  const response = await request(base, {
    method: "POST",
    body: JSON.stringify({ settings: ["x"], head: null, fingerprint: view.preview.fingerprint }),
  });
  expect(response.status).toBe(400);
  expect((await response.json()).error).toContain("no longer connected");
});

test("groups and their releases belong to the GitHub accounts the deployment lists", async () => {
  await create();
  const paths = ["/api/orgs/acme/groups", "/api/orgs/acme/groups/python-web/releases"];
  const configured = process.env.SELFBENCH_RELEASE_GITHUB_IDS;
  try {
    for (const listed of [undefined, "901"]) {
      if (listed) process.env.SELFBENCH_RELEASE_GITHUB_IDS = listed;
      else delete process.env.SELFBENCH_RELEASE_GITHUB_IDS;
      for (const path of paths) {
        expect((await request(path)).status).toBe(403);
        expect((await request(path, { method: "POST", body: "{}" })).status).toBe(403);
      }
    }
  } finally {
    process.env.SELFBENCH_RELEASE_GITHUB_IDS = configured;
  }
  expect((await request(paths[0] ?? "")).status).toBe(200);
  expect((await request(`${paths[1]}/preview`)).status).toBe(200);
});
