import { knownCostLabel } from "../evaluation/cost/total.js";
import { harnessLabels } from "../evaluation/models.js";
import { gateways, isGateway } from "../model-gateways/index.js";
import { directoryOf } from "../public/directory.js";
import { resultsName } from "../public/paths.js";
import { groupHref, type PublishedGroup } from "../public/release-groups.js";
import type { PublishedLine, PublishedResults, ReleaseSetting } from "../public/release-types.js";
import {
  DIRECTORY_VIEWS,
  type DirectoryView,
  defaultLineOf,
  listedIn,
  repositoryDescription,
} from "../public/seo.js";
import { escapeAttribute, escapeText } from "./http.js";
import { lineAt } from "./site-head.js";

/**
 * What a selfbench.dev page says before any script runs: its heading and content as plain HTML,
 * written by the server into the page's root. The site renders in the browser, so without it a
 * crawler that runs no scripts finds an empty page. The site's script replaces it with the page
 * itself, and until then everyone sees it, so it is never hidden: it is the same page, plainer,
 * set in the page's own column by page-text.css.
 */

/** The home page lists as many repositories as its directory shows (HomePage.tsx). */
const HOME_LIMIT = 100;

const percent = (value: number) => `${value.toFixed(value % 1 === 0 ? 0 : 1)}%`;
const dollars = (value: number) => (value === 0 ? "$0" : `$${value.toFixed(value < 0.1 ? 3 : 2)}`);
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const day = (iso: string) => iso.slice(0, 10);

export const link = (href: string, text: string) =>
  `<a href="${escapeAttribute(href)}">${escapeText(text)}</a>`;
export const HOME_LINK = `<p>${link("/", "All Repositories on SelfBench")}</p>`;

/** The page's main content, as the root's only child; `kind` sets its layout in page-text.css. */
export const main = (kind: "home" | "repository" | "group" | "missing", parts: readonly string[]) =>
  `<main class="page-text" data-page="${kind}">${parts.join("")}</main>`;

const listOf = (items: readonly string[]): string[] =>
  items.length > 0 ? [`<ul>${items.join("")}</ul>`] : [];

/** The home page's repository groups, most recently changed first, as list items. */
function groupItems(groups: readonly PublishedGroup[]): string[] {
  return groups.map((group) => {
    const names = group.members.map((member) => member.repository.fullName).join(", ");
    const summary = `${group.members.length} repositories (${names}), ${plural(group.tasks, "task")}, ${plural(group.settings.length, "setting")}, run by ${group.publisher.login}.`;
    return `<li>${link(groupHref(group.publisher.login, group.slug), group.name)} <span>${escapeText(summary)}</span></li>`;
  });
}

/** The directory's tabs, as links, so a crawler finds each view. */
const tabs = () =>
  `<nav>${Object.values(DIRECTORY_VIEWS)
    .map((each) => link(each.path, each.tab))
    .join(" ")}</nav>`;

/**
 * A directory view's heading and tabs, then one list, as the page lists it: for repositories, the
 * repository groups, then every repository's default line; for evals, every eval's. Newest first.
 */
export function homeBody(
  repositories: readonly (readonly PublishedLine[])[],
  groups: readonly PublishedGroup[] = [],
  view: DirectoryView = "repositories",
): string {
  const cards = directoryOf(repositories.flat())
    .filter((card) => card.defaultLine && listedIn(view, card))
    .slice(0, HOME_LIMIT);
  const repositoryItems = cards.map((card) => {
    // The repository's two picks, as its description names them: the most accurate setting and
    // the next on the frontier, the most accurate of those that cost less.
    const [best, next] = [...card.frontier].sort(
      (left, right) =>
        right.accuracy - left.accuracy ||
        left.costPerTaskUsd - right.costPerTaskUsd ||
        left.id.localeCompare(right.id),
    );
    const scored = (setting: { accuracy: number; costPerTaskUsd: number }) =>
      `${percent(setting.accuracy)} at ${dollars(setting.costPerTaskUsd)}`;
    const facts = [
      `${plural(card.tasks, "task")}, ${plural(card.settings, "setting")}, run by ${card.publisher.login}.`,
      best ? `Most accurate: ${best.model.label}, ${scored(best)} per task.` : "",
      next ? `Best for less: ${next.model.label}, ${scored(next)}.` : "",
    ];
    return `<li>${link(`/${resultsName(card)}`, card.repository.fullName)} <span>${escapeText(facts.filter(Boolean).join(" "))}</span></li>`;
  });
  const { heading, description } = DIRECTORY_VIEWS[view];
  return main("home", [
    `<h1>${escapeText(heading)}</h1>`,
    `<p>${escapeText(description)}</p>`,
    tabs(),
    ...listOf([...(view === "repositories" ? groupItems(groups) : []), ...repositoryItems]),
  ]);
}

const reasoning = ({ reasoningLevel: level }: ReleaseSetting) =>
  level === "xhigh" ? "X-High" : level.charAt(0).toUpperCase() + level.slice(1);
const access = (setting: ReleaseSetting) =>
  setting.custom
    ? "Custom Endpoint"
    : setting.signIn === "codex-login"
      ? "ChatGPT Sign-In"
      : setting.signIn === "claude-login"
        ? "Claude Sign-In"
        : setting.signIn === "muse-login"
          ? "Meta Sign-In"
          : isGateway(setting.provider)
            ? gateways[setting.provider].label
            : "API Key";

/** The settings table's columns, as the page's own table names them, plus the frontier it marks. */
const COLUMNS: readonly [string, (setting: ReleaseSetting) => string][] = [
  ["Model", (setting) => setting.model.label],
  ["Harness", (setting) => harnessLabels[setting.harness] ?? setting.harness],
  ["Reasoning", reasoning],
  ["Access", access],
  ["Accuracy", (setting) => percent(setting.accuracy)],
  [
    "Cost / Task",
    (setting) => knownCostLabel(setting.costPerTaskUsd, dollars, setting.costedTasks),
  ],
  [
    "Time / Task",
    (setting) =>
      setting.minutesPerTask === undefined ? "" : `${Math.round(setting.minutesPerTask)} min`,
  ],
  ["Frontier", (setting) => (setting.onFrontier ? "Yes" : "No")],
];

/** Most accurate first, then cheapest, as the page's table starts. */
const ranked = (settings: readonly ReleaseSetting[]) =>
  [...settings].sort(
    (left, right) =>
      right.accuracy - left.accuracy ||
      left.costPerTaskUsd - right.costPerTaskUsd ||
      left.id.localeCompare(right.id),
  );

/** Every setting, as the page's table starts. */
export function settingsTable(settings: readonly ReleaseSetting[]): string {
  const rows = ranked(settings).map((setting) => {
    const [model, ...rest] = COLUMNS.map(([, cell]) => escapeText(cell(setting)));
    return `<tr><th scope="row">${model}</th>${rest.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
  });
  const headings = COLUMNS.map(([heading]) => `<th scope="col">${escapeText(heading)}</th>`);
  return `<div class="page-text-table"><table><thead><tr>${headings.join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
}

/**
 * The published Model Summaries, as the page shows them: what the settings share, then each
 * covered setting's own section in the table's order, named by model, harness and reasoning.
 */
function summariesText(release: PublishedResults): string[] {
  const summaries = release.modelSummaries;
  if (!summaries) return [];
  const sections = ranked(release.settings).flatMap((setting) => {
    const text = summaries.settings[setting.id];
    if (!text) return [];
    const name = [
      setting.model.label,
      harnessLabels[setting.harness] ?? setting.harness,
      reasoning(setting),
    ].join(" · ");
    return [`<h3>${escapeText(name)}</h3>`, `<p>${escapeText(text)}</p>`];
  });
  return [
    "<h2>Model Summaries</h2>",
    summaries.overview ? `<p>${escapeText(summaries.overview)}</p>` : "",
    ...sections,
    `<p>${escapeText(`Written by ${summaries.model} from these results on ${day(summaries.summarizedAt)}.`)}</p>`,
  ];
}

/**
 * What a release published beyond its scores, as its page shows it below its table (a
 * repository's, a public benchmark's, or a group's): its model summaries, then that its results
 * by task and its tasks are there. Those themselves are kept out of crawls (robots.txt).
 */
export function publishedText(release: PublishedResults): string[] {
  return [
    ...summariesText(release),
    ...(release.trialsPublished
      ? [
          "<h2>Results by Task</h2>",
          "<p>Whether each setting passed each task, with how its attempt was graded and its transcript.</p>",
        ]
      : []),
    ...(release.tasksPublished
      ? [
          "<h2>Tasks</h2>",
          `<p>${escapeText(`All ${plural(release.tasks, "task")}, each with its instruction, tests, and solution to browse and download.`)}</p>`,
        ]
      : []),
  ];
}

/**
 * A repository page, or one publisher's line of it: the repository's name, what was measured and
 * by whom, every setting's scores, and the repository's other lines. Undefined when there is
 * nothing to show, as for its head (site-head.ts).
 */
export function repositoryBody(
  lines: readonly PublishedLine[],
  publisher?: string,
): string | undefined {
  const line = lineAt(lines, publisher);
  if (!line) return undefined;
  const { release } = line;
  const { fullName } = release.repository;
  const [owner, name] = fullName.split("/");
  // GitHub's description, without the emoji shortcodes the page drops too (cleanDescription).
  const about = release.repository.description?.replace(/:[a-z0-9_+-]+:\s*/g, "").trim();
  const fallback = defaultLineOf(lines);
  const facts = [
    `Run by ${release.publisher.login}`,
    `Released ${day(release.releasedAt)}`,
    plural(release.tasks, "task"),
    plural(release.settings.length, "setting"),
    ...(line.endorsed ? ["Endorsed by Maintainers"] : []),
  ];
  const others = lines
    .filter((other) => other !== line)
    .sort(
      (left, right) =>
        right.release.releasedAt.localeCompare(left.release.releasedAt) ||
        left.release.releaseId.localeCompare(right.release.releaseId),
    )
    .map((other) => {
      // Each line at its canonical address: the default line's is the repository's.
      const { tasks, settings, publisher: by, releasedAt } = other.release;
      const address = resultsName(other.release);
      const href = other === fallback ? `/${address}` : `/${address}/${by.login}`;
      const summary = `${plural(tasks, "task")}, ${plural(settings.length, "setting")}, released ${day(releasedAt)}.`;
      return `<li>${link(href, by.login)} <span>${escapeText(summary)}</span></li>`;
    });
  return main("repository", [
    // A long name wraps after the owner, as on the page.
    `<h1 class="name">${escapeText(owner ?? "")}/<wbr />${escapeText(name ?? "")}</h1>`,
    // The page's own lines under its name, then the head's summary of the results.
    about ? `<p>${escapeText(about)}</p>` : "",
    `<p>${escapeText(facts.join(" · "))}</p>`,
    "<h2>Model Tradeoffs</h2>",
    // The whole summary: only the head's copy is kept short for search results.
    `<p>${escapeText(repositoryDescription(line, Number.POSITIVE_INFINITY))}</p>`,
    "<h2>All Settings</h2>",
    settingsTable(release.settings),
    ...publishedText(release),
    ...(others.length > 0
      ? ["<h2>Other Benchmarks of This Repo</h2>", `<ul>${others.join("")}</ul>`]
      : []),
    HOME_LINK,
  ]);
}

/** A page the site cannot show: a repository with nothing released, or no page at all. */
export function notFoundBody(fullName?: string): string {
  return main("missing", [
    fullName ? `<h1 class="name">${escapeText(fullName)}</h1>` : "<h1>Page Not Found</h1>",
    `<p>${fullName ? "No evals for this repo yet." : "Nothing is at this address."}</p>`,
    HOME_LINK,
  ]);
}

/**
 * Past this, a page carries no data and the site fetches it as it does between pages: the block
 * is read before the page can draw, so it must stay small next to the page itself.
 */
const DATA_LIMIT = 256 * 1024;

/**
 * The API response a page's first render reads, carried in the page itself: `body` is exactly
 * what `url` answers. The site takes it instead of asking (api-source.ts), which saves the round
 * trip between the script starting and the page appearing. `<` is escaped, so nothing in a
 * release can close the script.
 */
export function pageData(url: string, body: string | undefined): string {
  if (body === undefined || body.length > DATA_LIMIT) return "";
  return `<script type="application/json" id="page-data" data-url="${escapeAttribute(url)}">${body.replaceAll("<", "\\u003c")}</script>`;
}
