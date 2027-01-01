import { expect, test } from "bun:test";
import { createPublicReleaseRoutes } from "../src/api/routes/public-releases.js";
import { sitePages } from "../src/api/site-pages.js";
import type { PublishedGroup } from "../src/public/release-groups.js";
import type { PublishedLine, ReleaseSetting } from "../src/public/release-types.js";

const setting = (overrides: Partial<ReleaseSetting> & { id: string }): ReleaseSetting => ({
  model: { catalogId: overrides.id, name: `openai/${overrides.id}`, label: overrides.id },
  harness: "codex",
  reasoningLevel: "high",
  provider: "openai",
  custom: false,
  tasks: 10,
  passed: 5,
  accuracy: 50,
  costPerTaskUsd: 1,
  totalCostUsd: 10,
  onFrontier: true,
  ...overrides,
});

import { visibleResults } from "../src/public/visible-results.js";

const errored = setting({
  id: "Errored",
  graded: 9,
  errors: 1,
  accuracy: 90,
  passed: 9,
  costPerTaskUsd: 0.5,
});
const incomplete = setting({ id: "Incomplete", graded: 9, attempted: 9 });
const unpriced = setting({ id: "Unpriced", graded: 9, unpriced: 1 });
const inconsistent = setting({ id: "Inconsistent", errors: 1 });
const clean = setting({ id: "Complete", graded: 10, passed: 8, accuracy: 80, onFrontier: false });
const legacy = setting({ id: "Legacy", passed: 0, accuracy: 0, costPerTaskUsd: 0.25 });
const variant = setting({
  id: "Ablation",
  graded: 10,
  ablation: "Example",
  passed: 10,
  accuracy: 100,
  costPerTaskUsd: 0.01,
});
const endorsed = false;
const release: PublishedLine["release"] = {
  schemaVersion: 1,
  releaseId: "coverage",
  releasedAt: "2026-12-25T00:00:00Z",
  publisher: { login: "test", kind: "org" },
  tasks: 10,
  frontier: [errored.id, legacy.id],
  repository: { id: 1, fullName: "test/coverage" },
  settings: [errored, incomplete, unpriced, inconsistent, clean, legacy, variant],
  tasksPublished: true,
  trialsPublished: true,
  modelSummaries: {
    overview: "Hidden comparison",
    settings: { [errored.id]: "Hidden summary", [clean.id]: "Complete setting summary" },
    model: "example/model",
    summarizedAt: "2026-12-25T00:00:00Z",
  },
};

test("a single inconsistent coverage counter excludes a setting even with a perfect score", () => {
  const settings = [clean];
  for (const field of ["attempted", "graded", "errors", "unpriced"] as const) {
    for (const value of field === "attempted" || field === "graded" ? [9, 11] : [1]) {
      settings.push(setting({ id: field + value, passed: 10, accuracy: 100, [field]: value }));
    }
  }
  const view = visibleResults({ ...release, settings });
  expect(view.settings.map((row) => row.id)).toEqual([clean.id]);
  expect(view.frontier).toEqual([clean.id]);
});

const origin = "https://selfbench.test";

test("one filtered view drives API, SSR text, head and client page data without rewriting scores", async () => {
  const routes = createPublicReleaseRoutes({ currentLines: async () => [{ release, endorsed }] });
  const path = "/test/coverage";
  const api = `/api/public/results${path}`;
  const data = await routes.repositoryBody("test/coverage");
  expect(data).toBeDefined();
  const rendered = await sitePages(origin, routes)(path);
  const { lines } = JSON.parse(data ?? "") as { lines: PublishedLine[] };
  expect(lines[0]?.release.settings).toEqual([
    { ...clean, onFrontier: true },
    legacy,
    { ...variant, onFrontier: false },
  ]);
  expect(lines[0]?.release.frontier).toEqual([clean.id, legacy.id]);
  expect(lines[0]?.release.tasks).toBe(10);
  expect(rendered.data).toContain(`data-url="${api}">${data}</script>`);
  expect(rendered.status).toBe(200);
  expect(rendered.body).toContain("Complete setting summary");
  expect(rendered.head.description).toContain("Most accurate: Complete, 80%");
  const directory = await routes.directoryBody();
  expect(JSON.parse(directory).cards[0]).toMatchObject({ tasks: 10, settings: 3 });
  for (const content of [
    data,
    rendered.body,
    rendered.data,
    rendered.head.description,
    directory,
  ]) {
    for (const omitted of [
      errored.id,
      incomplete.id,
      unpriced.id,
      inconsistent.id,
      "Hidden comparison",
      "Hidden summary",
    ]) {
      expect(content).not.toContain(omitted);
    }
  }
  expect(release.settings).toHaveLength(7);
  expect(release.settings.find(({ id }) => id === clean.id)?.onFrontier).toBe(false);
});

test("a release with no eligible settings keeps its page and published tasks, but no result grid", async () => {
  const hidden = { ...release, settings: [errored] };
  const routes = createPublicReleaseRoutes({
    currentLines: async () => [{ release: hidden, endorsed }],
  });
  const rendered = await sitePages(origin, routes)("/test/coverage");
  expect(rendered.status).toBe(200);
  expect(rendered.body).toContain("No settings have a complete set of graded results.");
  expect(rendered.body).toContain("<h2>Tasks</h2>");
  expect(rendered.body).not.toContain("All Settings");
  expect(rendered.body).not.toContain("Results by Task");
  const { lines } = JSON.parse((await routes.repositoryBody("test/coverage")) ?? "");
  expect(lines[0].release).toMatchObject({
    tasks: 10,
    settings: [],
    frontier: [],
    tasksPublished: true,
  });
  expect(lines[0].release).not.toHaveProperty("trialsPublished");
  expect(lines[0].release).not.toHaveProperty("modelSummaries");
  expect(hidden.trialsPublished).toBe(true);
});

test("groups omit the same settings from member scores and the group directory", async () => {
  const score = (accuracy: number) => ({
    tasks: 10,
    passed: accuracy / 10,
    accuracy,
    costPerTaskUsd: 1,
    costedTasks: 10,
  });
  const group: PublishedGroup = {
    ...release,
    slug: "coverage",
    name: "Example Group",
    updatedAt: release.releasedAt,
    settings: [errored, clean],
    members: [
      {
        repository: release.repository,
        tasks: 10,
        scores: { [errored.id]: score(90), [clean.id]: score(80) },
      },
    ],
  };
  const routes = createPublicReleaseRoutes({
    currentLines: async () => [],
    currentGroups: async () => [group],
  });
  const rendered = await sitePages(origin, routes)(`/groups/${group.publisher.login}/coverage`);
  expect(rendered.body).toContain("Most accurate here: Complete, 80%");
  expect(rendered.data).not.toContain(errored.id);
  expect((await routes.groupFor(group.publisher.login, "coverage"))?.members[0]?.scores).toEqual({
    [clean.id]: score(80),
  });
  expect(await routes.directoryBody()).not.toContain(errored.id);
});
