import { expect, test } from "bun:test";
import { homeBody, notFoundBody, repositoryBody, settingsTable } from "../src/api/site-body.js";
import type { PublishedLine, ReleaseSetting } from "../src/public/release-types.js";
import { HOME_HEADING } from "../src/public/seo.js";
import { SETTINGS_TABLE_COLUMNS } from "../src/public/setting-table.js";

const setting = (id: string, label: string, accuracy: number, costPerTaskUsd: number) =>
  ({
    id,
    model: { catalogId: id, name: `openai/${id}`, label },
    harness: "codex",
    reasoningLevel: "high",
    provider: "openai",
    signIn: "api-key",
    custom: false,
    tasks: 10,
    passed: accuracy / 10,
    accuracy,
    costPerTaskUsd,
    totalCostUsd: costPerTaskUsd * 10,
    onFrontier: accuracy > 60,
  }) as ReleaseSetting;

const line = (
  fullName: string,
  publisher: string,
  releasedAt: string,
  settings: ReleaseSetting[],
): PublishedLine => ({
  release: {
    schemaVersion: 1,
    releaseId: `${fullName}/${publisher}@${releasedAt}`,
    releasedAt,
    repository: {
      id: fullName.length,
      fullName,
      description: "The React Framework :rocket:",
      language: "TypeScript",
      defaultBranch: "main",
      stars: 10,
      pushedAt: "2026-09-01T00:00:00Z",
      ownerAvatarUrl: "https://github.com/owner.png",
    },
    publisher: { login: publisher, kind: "org" },
    tasks: 13,
    settings,
    frontier: settings.filter((each) => each.onFrontier).map((each) => each.id),
  },
  endorsed: false,
});

const settings = [
  setting("sol", "GPT-6 Sol", 92.3, 2.87),
  setting("luna", "GPT-6 Luna", 69.2, 0.36),
  setting("weak", "Weak <Model>", 40, 5),
];
const acme = line("vercel/next.js", "acme", "2026-09-02T00:00:00Z", settings);
const marco = line("vercel/next.js", "marco", "2026-09-01T00:00:00Z", settings.slice(0, 1));

const count = (html: string, tag: string) => html.split(`<${tag}`).length - 1;

test("the home page's text has its heading and a link to each repository", () => {
  const html = homeBody([[acme, marco]]);
  expect(count(html, "h1")).toBe(1);
  expect(html).toContain(`<h1>${HOME_HEADING}</h1>`);
  // One entry per repository, at its default line.
  expect(count(html, "li")).toBe(1);
  expect(html).toContain('<a href="/vercel/next.js">vercel/next.js</a>');
  expect(html).toContain("13 tasks, 3 settings, run by acme.");
  expect(homeBody([])).not.toContain("<ul>");
});

test("a repository page's text names it and lists every setting", () => {
  const html = repositoryBody([acme, marco]) ?? "";
  expect(count(html, "h1")).toBe(1);
  expect(html).toContain("vercel/<wbr />next.js</h1>");
  // One row per setting, most accurate first, under the page's own column names.
  expect(count(html.split("<tbody>")[1]?.split("</tbody>")[0] ?? "", "tr")).toBe(3);
  expect(html.indexOf("GPT-6 Sol")).toBeLessThan(html.indexOf("GPT-6 Luna"));
  expect(html).toContain('<th scope="col">Cost / Task</th>');
  expect(html).toContain('<th scope="col">Time / Task</th>');
  // The GitHub description without emoji shortcodes, and the other publisher's line.
  expect(html).toContain("<p>The React Framework</p>");
  expect(html).toContain('<a href="/vercel/next.js/marco">marco</a>');
});

test("a publisher's line links back to the repository's default line", () => {
  const html = repositoryBody([acme, marco], "MARCO") ?? "";
  expect(html).toContain("Run by marco");
  expect(html).toContain('<a href="/vercel/next.js">acme</a>');
  expect(repositoryBody([acme], "nobody")).toBeUndefined();
});

test("text from a release cannot break out of the page", () => {
  const html = repositoryBody([acme]) ?? "";
  expect(html).toContain("Weak &lt;Model&gt;");
  expect(html).not.toContain("Weak <Model>");
});

test("a page that is not found still has one heading", () => {
  expect(count(notFoundBody("nobody/nothing"), "h1")).toBe(1);
  expect(notFoundBody()).toContain("<h1>Page Not Found</h1>");
});

test("a release that published its tasks says so under its own heading, without listing them", () => {
  const published = { ...acme, release: { ...acme.release, tasksPublished: true as const } };
  const html = repositoryBody([published]) ?? "";
  expect(html).toContain("<h2>Tasks</h2>");
  expect(html).toContain("All 13 tasks, each with its instruction, tests, and solution");
  expect(repositoryBody([acme]) ?? "").not.toContain("<h2>Tasks</h2>");
});

test("a release that published its trials says so under the grid's heading, before the tasks", () => {
  const release = { ...acme.release, tasksPublished: true as const };
  const html = repositoryBody([{ ...acme, release: { ...release, trialsPublished: true } }]) ?? "";
  expect(html).toContain("<h2>Results by Task</h2>");
  expect(html.indexOf("Results by Task")).toBeLessThan(html.indexOf("<h2>Tasks</h2>"));
  expect(repositoryBody([{ ...acme, release }]) ?? "").not.toContain("Results by Task");
});

test("published model summaries follow the settings table, each under its setting's name", () => {
  const modelSummaries = {
    overview: "All of them stop <early>.",
    settings: { luna: "It misses edge cases.", sol: "It finishes migrations." },
    model: "gpt-6-luna",
    summarizedAt: "2026-10-20T12:00:00.000Z",
  };
  const html = repositoryBody([{ ...acme, release: { ...acme.release, modelSummaries } }]) ?? "";
  expect(html).toContain("<h2>Model Summaries</h2>");
  expect(html).toContain("All of them stop &lt;early&gt;.");
  // In the table's order, most accurate first; a setting without a section has none.
  expect(html.indexOf("It finishes migrations.")).toBeLessThan(
    html.indexOf("It misses edge cases."),
  );
  expect(html).toContain("<h3>GPT-6 Sol · Codex · High</h3>");
  expect(html).not.toContain("Weak &lt;Model&gt; · Codex");
  expect(html).toContain("Written by gpt-6-luna from these results on 2026-10-20.");
  expect(html.indexOf("<h2>All Settings</h2>")).toBeLessThan(html.indexOf("Model Summaries"));
  expect(count(html, "h1")).toBe(1);
  expect(repositoryBody([acme]) ?? "").not.toContain("Model Summaries");
});

test("SSR settingsTable uses SETTINGS_TABLE_COLUMNS and renders cohort breakdowns", () => {
  const partial: ReleaseSetting = {
    ...setting("partial", "Partial Model", 25, 1.5),
    tasks: 20,
    passed: 5,
    attempted: 12,
    graded: 10,
    errors: 1,
    unpriced: 1,
    minutesPerTask: 90,
  };
  const ssr = settingsTable([partial]);
  const ssrHeaders = [...ssr.matchAll(/<th scope="col">([^<]+)<\/th>/g)].map((m) => m[1]);
  expect(ssrHeaders).toEqual(SETTINGS_TABLE_COLUMNS.map((column) => column.header));
  expect(ssr).toContain("10/20 graded · 1 error · 1 unpriced");
  expect(ssr).toContain("1.5 h");
  const exploratory = repositoryBody([
    { ...acme, release: { ...acme.release, cohortMode: "intersection" } },
  ]);
  expect(exploratory).toContain("Exploratory · Shared Tasks");
});
