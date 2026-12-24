import { expect, test } from "bun:test";
import { ReleaseRefused } from "../src/public/release-build.js";
import { approvedTasks, full, inputs, names, publish, rowsOf } from "./support/release-fixture.js";

const context = {
  repository: { id: 70107786, fullName: "vercel/next.js" },
  publisher: { login: "acme", kind: "org" as const },
};
const tPrev = names(1, 40);
const baseRuns = () => names(1, 10).map((index) => full(`s${index.slice(1)}`, tPrev));

test("publishing the tasks marks the release and needs each task's compiled files", () => {
  const runs = baseRuns();
  const all = inputs({ runs });
  const chosen = rowsOf(all).map((row) => row.key);
  const withBundles = inputs({
    runs,
    tasks: approvedTasks(tPrev).map((task) => ({
      ...task,
      bundleKey: `tasks/${task.taskId}.tar.gz`,
    })),
  });
  const quiet = publish(withBundles, chosen, context);
  const published = publish(withBundles, chosen, context, { publishTasks: true });
  expect(quiet.payload.tasksPublished).toBeUndefined();
  expect(published.payload.tasksPublished).toBe(true);
  // A different public page, so a release of its own even with the same results.
  expect(published.hash).not.toBe(quiet.hash);
  // A task with no compiled files cannot be published.
  expect(() => publish(all, chosen, context, { publishTasks: true })).toThrow(ReleaseRefused);
});

test("publishing the trials marks the release, but only alongside its tasks", () => {
  const runs = baseRuns();
  const withBundles = inputs({
    runs,
    tasks: approvedTasks(tPrev).map((task) => ({
      ...task,
      bundleKey: `tasks/${task.taskId}.tar.gz`,
    })),
  });
  const chosen = rowsOf(withBundles).map((row) => row.key);
  const tasksOnly = publish(withBundles, chosen, context, { publishTasks: true });
  const trials = publish(withBundles, chosen, context, {
    publishTasks: true,
    publishTrials: true,
  });
  expect(tasksOnly.payload.trialsPublished).toBeUndefined();
  expect(trials.payload.trialsPublished).toBe(true);
  expect(trials.hash).not.toBe(tasksOnly.hash);
  // The results name the tasks, so trials alone publish nothing more.
  const alone = publish(withBundles, chosen, context, { publishTrials: true });
  expect(alone.payload.trialsPublished).toBeUndefined();
});

test("publishing model summaries keeps the report's sections on the chosen settings", () => {
  const all = inputs({ runs: baseRuns() });
  const [first, second, ...rest] = rowsOf(all).map((row) => ({
    key: row.key,
    id: JSON.parse(row.key).join("|"),
  }));
  if (!first || !second) throw new Error("Missing settings");
  const report = {
    overview: "They all stop early.",
    summaries: [
      { configuration: first.key, text: "It finishes.", tasks: 40, passed: 30 },
      { configuration: second.key, text: "It stops early.", tasks: 40, passed: 20 },
    ],
    model: "gpt-6-luna",
    summarizedAt: "2026-10-20T12:00:00.000Z",
  };
  const everything = [first.key, second.key, ...rest.map((setting) => setting.key)];
  const published = publish(
    all,
    everything,
    { ...context, summaries: report },
    { publishSummaries: true },
  );
  expect(published.payload.modelSummaries).toEqual({
    overview: "They all stop early.",
    settings: { [first.id]: "It finishes.", [second.id]: "It stops early." },
    model: "gpt-6-luna",
    summarizedAt: "2026-10-20T12:00:00.000Z",
  });
  expect(published.hash).not.toBe(publish(all, everything, context).hash);
  // The overview names every setting it compared, so it is left out with one of them.
  const without = publish(
    all,
    [first.key, ...rest.map((setting) => setting.key)],
    {
      ...context,
      summaries: report,
    },
    { publishSummaries: true },
  );
  expect(without.payload.modelSummaries).toEqual({
    settings: { [first.id]: "It finishes." },
    model: "gpt-6-luna",
    summarizedAt: "2026-10-20T12:00:00.000Z",
  });
  // Nor when the reply compared a setting it wrote no section on, which the overview may name.
  const partial = publish(
    all,
    [first.key],
    {
      ...context,
      summaries: {
        ...report,
        summaries: report.summaries.slice(0, 1),
        compared: [first.key, second.key],
      },
    },
    { publishSummaries: true },
  );
  expect(partial.payload.modelSummaries?.overview).toBeUndefined();
  // A report on none of the chosen settings is refused rather than published empty.
  if (rest.length)
    expect(() =>
      publish(
        all,
        rest.map((setting) => setting.key),
        { ...context, summaries: report },
        { publishSummaries: true },
      ),
    ).toThrow(ReleaseRefused);
});

test("public summaries stay as they are until updated, and go with their settings", () => {
  const all = inputs({ runs: baseRuns() });
  const [first = "", second = ""] = rowsOf(all).map((row) => row.key);
  const report = (text: string, summarizedAt: string) => ({
    overview: `${text} overall`,
    summaries: [first, second].map((configuration) => ({
      configuration,
      text,
      tasks: 40,
      passed: 40,
    })),
    model: "gpt-6-luna",
    summarizedAt,
  });
  const old = { ...context, summaries: report("Old", "2026-10-20T12:00:00.000Z") };
  const latest = { ...context, summaries: report("New", "2026-10-21T12:00:00.000Z") };
  const built = publish(all, [first, second], old, { publishSummaries: true });
  const { payload, detail } = built;
  const live = inputs({
    runs: baseRuns(),
    published: {
      releasedAt: "2026-10-20T13:00:00.000Z",
      settings: payload.settings,
      keys: detail.settings,
      tasks: detail.tasks,
      releasedTasks: detail.releasedTasks,
      results: detail.results,
      settingsDetail: {},
      tasksPublished: false,
      trialsPublished: false,
      ...(payload.modelSummaries ? { modelSummaries: payload.modelSummaries } : {}),
    },
  });
  const kept = publish(live, undefined, latest).payload.modelSummaries;
  expect(kept).toEqual(payload.modelSummaries);
  const fewer = publish(live, [first], latest).payload.modelSummaries;
  expect(Object.values(fewer?.settings ?? {})).toEqual(["Old"]);
  expect(fewer?.overview).toBeUndefined();
  const updated = publish(live, undefined, latest, { updateSummaries: true });
  expect(updated.payload.modelSummaries).toMatchObject({
    overview: "New overall",
    summarizedAt: "2026-10-21T12:00:00.000Z",
  });
});
