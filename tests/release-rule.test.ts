import { expect, test } from "bun:test";
import { ReleaseRefused } from "../src/public/release-build.js";
import { type Published, previewRelease } from "../src/public/release-preview.js";
import { frontierOf } from "../src/public/release-rule.js";
import {
  approvedTasks,
  full,
  inputs,
  key,
  names,
  publish,
  rowsOf,
  run,
} from "./support/release-fixture.js";

/** Worked cases of the release rule: what a publish keeps, adds, updates, and drops. */
const context = {
  repository: { id: 70107786, fullName: "vercel/next.js" },
  publisher: { login: "acme", kind: "org" as const },
};
const tPrev = names(1, 40);
const sPrev = names(1, 10).map((index) => `s${index.slice(1)}`);
const keyOf = (model: string) => JSON.stringify([model, "codex", "default"]);
const baseRuns = () => sPrev.map((model) => full(model, tPrev));

/** `built` as the line's public release, its setting keys as `stored` writes them. */
function published(
  built: ReturnType<typeof publish>,
  stored: (key: string) => string = (same) => same,
): Published {
  const { payload, detail } = built;
  return {
    releasedAt: "2026-09-02T00:00:00.000Z",
    settings: payload.settings,
    keys: detail.settings.map(stored),
    tasks: detail.tasks,
    releasedTasks: detail.releasedTasks,
    results: Object.fromEntries(
      Object.entries(detail.results).map(([setting, results]) => [stored(setting), results]),
    ),
    settingsDetail: {},
    ...(payload.cohortMode ? { cohortMode: payload.cohortMode } : {}),
    tasksPublished: false,
    trialsPublished: false,
  };
}

test("publishing again keeps every public score, whatever the results give now", () => {
  const first = publish(inputs({ runs: baseRuns() }), [keyOf("s1"), keyOf("s2")], context);
  const rerun = run({
    model: "s1",
    createdAt: "2026-09-03T00:00:00Z",
    results: Object.fromEntries(tPrev.map((name) => [name, 0])),
  });
  const all = inputs({ runs: [...baseRuns(), rerun], published: published(first) });
  const again = publish(all, undefined, context);
  expect(again.payload).toEqual(first.payload);
  expect(again.hash).toBe(first.hash);
  expect(rowsOf(all).filter((row) => row.changed)).toMatchObject([
    { key: keyOf("s1"), published: { passed: 40 }, next: { passed: 0 } },
  ]);
  const updated = publish(all, undefined, context, { update: [keyOf("s1")] });
  expect(updated.payload.settings.map((setting) => setting.passed)).toEqual([0, 40]);
});

test("a row kept from a release under an older key is still its setting's", () => {
  const legacy = (current: string) => {
    const [model, harness, level] = JSON.parse(current);
    return JSON.stringify([model, harness, "openai", "api-key", level, ""]);
  };
  const first = publish(inputs({ runs: baseRuns() }), [keyOf("s1")], context);
  const all = inputs({ runs: baseRuns(), published: published(first, legacy) });
  const [row] = rowsOf(all).filter((entry) => entry.published);
  expect(row).toMatchObject({ key: keyOf("s1"), changed: false });
  expect(publish(all, undefined, context).detail.settings).toEqual([legacy(keyOf("s1"))]);
});

test("the published tasks stay until the publisher moves to the approved ones", () => {
  const first = publish(inputs({ runs: baseRuns() }), [keyOf("s1")], context);
  const tasks = approvedTasks(names(1, 41)).map((task) =>
    task.taskId === "t7" ? { ...task, state: "rejected" as const, runnable: false } : task,
  );
  const all = inputs({ runs: baseRuns(), tasks, published: published(first) });
  const { cohorts } = previewRelease(all);
  expect([cohorts.published?.tasks, cohorts.current?.tasks]).toEqual([40, 40]);
  expect(publish(all, undefined, context).detail.tasks).toContain(key("t7"));
  // A re-run on t7, public but no longer approved, still makes an open page stale.
  const rerun = run({ model: "s1", createdAt: "2026-09-03T00:00:00Z", results: { t7: 0 } });
  const later = inputs({ runs: [...baseRuns(), rerun], tasks, published: published(first) });
  expect(previewRelease(later).fingerprint).not.toBe(previewRelease(all).fingerprint);
  const moved = publish(all, undefined, context, { tasks: "current" });
  expect(moved.detail.tasks).toContain(key("t41"));
  expect(moved.detail.tasks).not.toContain(key("t7"));
  // s1 never ran t41, so it counts against it.
  expect(moved.payload.settings[0]).toMatchObject({ tasks: 40, passed: 39 });
});

test("empty and unknown selections are refused", () => {
  const all = inputs({ runs: baseRuns() });
  expect(() => publish(all, [], context)).toThrow(ReleaseRefused);
  expect(() => publish(all, undefined, context)).toThrow(ReleaseRefused);
  expect(() => publish(all, [keyOf("nobody")], context)).toThrow(ReleaseRefused);
});

test("a repeated trial counts once, and the later one wins", () => {
  const early = run({ model: "s1", createdAt: "2026-09-01T00:00:00Z", results: { t3: 0 } });
  const late = run({ model: "s1", createdAt: "2026-09-02T00:00:00Z", results: { t3: 1 } });
  for (const runs of [
    [early, late],
    [late, early],
  ]) {
    const all = inputs({ runs, tasks: approvedTasks(["t3"]) });
    const release = publish(all, [keyOf("s1")], context);
    expect(release.payload.settings[0]?.passed).toBe(1);
    expect(release.payload.settings[0]?.tasks).toBe(1);
  }
});

test("failed, unverified, out-of-range, and costless trials are not results", () => {
  const partial = run({
    model: "s2",
    results: {
      t1: 1,
      t2: { status: "failed" },
      t3: { modelVerified: false },
      t4: { rewards: { reward: 1.5 } },
      t5: 1,
      t6: { apiCostUsd: Number.NaN },
      t7: { apiCostUsd: -1 },
    },
  });
  // A trial whose cost was never recorded.
  delete partial.trials[4]?.apiCostUsd;
  const all = inputs({ runs: [partial], tasks: approvedTasks(names(1, 7)) });
  expect(rowsOf(all)[0]?.next?.graded).toBe(1);
});

test("provider, sign-in, and endpoint runs combine by model with the latest trial per task", () => {
  const older = run({
    model: "gpt-6-sol",
    thinking: "high",
    results: { t1: { rewards: { reward: 0 }, apiCostUsd: 2 }, t2: 1 },
  });
  const routed = run({
    model: "openai/gpt-6-sol",
    provider: "openrouter",
    thinking: "high",
    results: { t1: { rewards: { reward: 1 }, apiCostUsd: 3 } },
  });
  const all = inputs({
    runs: [
      older,
      routed,
      full("qwen", ["t1"], { provider: "custom", credential: "host-a" }),
      full("qwen", ["t2"], { provider: "custom", credential: "host-b" }),
    ],
    tasks: approvedTasks(["t1", "t2"]),
  });
  const rows = rowsOf(all);
  expect(rows.map((row) => row.next?.graded)).toEqual([2, 2]);
  const release = publish(
    all,
    rows.map((row) => row.key),
    context,
  );
  const sol = release.payload.settings.find((setting) => setting.model.label === "GPT-6 Sol");
  expect(sol).toMatchObject({ passed: 2, totalCostUsd: 4, tasks: 2 });
  expect(sol?.signIn).toBeUndefined();
  expect(release.payload.settings.find((setting) => setting.custom)?.tasks).toBe(2);
  expect(JSON.stringify(release.payload)).not.toMatch(/a\.example|b\.example|endpoint/);
});

test("the same inputs give the same hash, whatever the run order", () => {
  const runs = baseRuns();
  const all = inputs({ runs });
  const chosen = rowsOf(all).map((row) => row.key);
  const first = publish(all, chosen, context);
  const again = publish(inputs({ runs: [...runs].reverse() }), [...chosen].reverse(), context);
  expect(again.hash).toBe(first.hash);
  expect(previewRelease(inputs({ runs: [...runs].reverse() })).fingerprint).toBe(
    previewRelease(all).fingerprint,
  );
});

test("an edited review note changes the fingerprint but not the release hash", () => {
  const runs = baseRuns();
  const all = inputs({ runs });
  const noted = inputs({
    runs,
    tasks: approvedTasks(tPrev).map((task) =>
      task.taskId === "t1" ? { ...task, note: "edited" } : task,
    ),
  });
  expect(previewRelease(noted).fingerprint).not.toBe(previewRelease(all).fingerprint);
  const chosen = rowsOf(all).map((row) => row.key);
  expect(publish(noted, chosen, context).hash).toBe(publish(all, chosen, context).hash);
});

test("a setting whose only trials are on unapproved tasks is not listed", () => {
  const rows = rowsOf(inputs({ runs: [...baseRuns(), full("gone", ["t99"])] }));
  expect(rows.map((row) => row.label)).not.toContain("GONE");
});

test("scores: accuracy is a percentage and cost is per task; frontier drops dominated settings", () => {
  const all = inputs({
    runs: [
      run({
        model: "cheap",
        results: {
          t1: { rewards: { reward: 1 }, apiCostUsd: 0.5 },
          t2: { rewards: { reward: 0 }, apiCostUsd: 0.5 },
        },
      }),
      run({ model: "best", results: { t1: { apiCostUsd: 3 }, t2: { apiCostUsd: 5 } } }),
      run({
        model: "worse",
        results: { t1: { apiCostUsd: 4 }, t2: { rewards: { reward: 0 }, apiCostUsd: 4 } },
      }),
    ],
    tasks: approvedTasks(["t1", "t2"]),
  });
  const chosen = rowsOf(all).map((row) => row.key);
  const { payload } = publish(all, chosen, context);
  const byLabel = Object.fromEntries(
    payload.settings.map((setting) => [setting.model.label, setting]),
  );
  expect(byLabel.CHEAP?.accuracy).toBe(50);
  expect(byLabel.CHEAP?.costPerTaskUsd).toBe(0.5);
  expect(byLabel.BEST?.costPerTaskUsd).toBe(4);
  expect(byLabel.BEST?.totalCostUsd).toBe(8);
  expect(byLabel.WORSE?.onFrontier).toBe(false);
  expect(payload.frontier.length).toBe(2);
  expect(
    frontierOf([
      { id: "x", accuracy: 1, costPerTaskUsd: 1 },
      { id: "y", accuracy: 1, costPerTaskUsd: 1 },
    ]),
  ).toEqual(new Set(["x", "y"]));
});

test("the public payload carries no task-level or private fields", () => {
  const all = inputs({ runs: baseRuns() });
  const { payload } = publish(all, [keyOf("s1")], context);
  const text = JSON.stringify(payload);
  for (const hidden of ["gen", "t1", "priya", "sandbox", "modal", "pricing", "tokens"])
    expect(text).not.toContain(`"${hidden}`);
  expect(Object.keys(payload).sort()).toEqual(
    [
      "cohortMode",
      "frontier",
      "publisher",
      "repository",
      "schemaVersion",
      "settings",
      "tasks",
    ].sort(),
  );
});
