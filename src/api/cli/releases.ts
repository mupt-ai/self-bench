import type { ReleaseView } from "../../public/release-views.js";
import { requestJson } from "./api-client.js";
import { flag, list, parse, scopePath, type Values } from "./args.js";
import { print, table } from "./output.js";

type Preview = ReleaseView["preview"];
type Row = NonNullable<Preview["cohorts"]["current"]>["rows"][number];

/**
 * `release preview|publish|unpublish`: a public repository's, group's, or benchmark's results on
 * selfbench.dev. Publishing changes only what its flags name, on the preview it just read, so it
 * never publishes unseen results.
 */
export async function releaseCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  const { values } = parse(rest, {
    setting: { type: "string", multiple: true },
    add: { type: "string", multiple: true },
    remove: { type: "string", multiple: true },
    update: { type: "string", multiple: true },
    "all-settings": { type: "boolean", default: false },
    "update-all": { type: "boolean", default: false },
    "current-tasks": { type: "boolean", default: false },
    "publish-tasks": { type: "boolean" },
    "no-publish-tasks": { type: "boolean" },
    "publish-trials": { type: "boolean" },
    "no-publish-trials": { type: "boolean" },
    "publish-summaries": { type: "boolean" },
    "no-publish-summaries": { type: "boolean" },
    "update-summaries": { type: "boolean" },
  });
  if (flag(values, "import") !== undefined) throw new Error("Private imports cannot be released");
  const base = `${scopePath(values)}/releases`;
  if (action === "unpublish") {
    const reply = await requestJson(`${base}/unpublish`, "POST", {});
    return print(values, reply, () => "Unpublished.");
  }
  if (action !== "preview" && action !== "publish")
    throw new Error("usage: sbench release preview|publish|unpublish --repo R");
  const view = (await requestJson(`${base}/preview`)) as unknown as ReleaseView;
  const current = values["current-tasks"] === true || !view.preview.published;
  const cohort =
    (current ? view.preview.cohorts.current : undefined) ?? view.preview.cohorts.published;
  if (!cohort) throw new Error("nothing to publish yet; run models on approved tasks first");
  if (action === "preview") return print(values, view, () => previewView(view, cohort));
  const toggle = (name: "tasks" | "trials" | "summaries") =>
    values[`publish-${name}`] === true
      ? true
      : values[`no-publish-${name}`] === true
        ? false
        : undefined;
  const [tasks, trials, summaries] = [toggle("tasks"), toggle("trials"), toggle("summaries")];
  const reply = await requestJson(base, "POST", {
    ...chosen(values, cohort.rows),
    tasks: current ? "current" : "published",
    head: view.head?.id ?? null,
    fingerprint: view.preview.fingerprint,
    ...(tasks === undefined ? {} : { publishTasks: tasks }),
    ...(trials === undefined ? {} : { publishTrials: trials }),
    ...(summaries === undefined ? {} : { publishSummaries: summaries }),
    ...(values["update-summaries"] === true ? { updateSummaries: true } : {}),
  });
  const { release, unchanged } = reply as unknown as {
    release: { settings: number; tasks: number };
    unchanged?: boolean;
  };
  print(values, reply, () =>
    unchanged
      ? "Nothing changed."
      : `Published ${release.settings} settings on ${release.tasks} tasks.`,
  );
}

/**
 * The rows to be public and those to update: what is public now, or exactly the `--setting`
 * keys, then `--add` and `--remove`.
 */
function chosen(values: Values, rows: Row[]) {
  const keys = new Set(rows.map((row) => row.key));
  const named = (flag: string) => {
    const given = list(values, flag);
    const unknown = given.filter((key) => !keys.has(key));
    if (unknown.length) throw new Error(`not in the preview: ${unknown.join(", ")}`);
    return given;
  };
  const exact = named("setting");
  const [add, remove, update] = [named("add"), named("remove"), named("update")];
  const start =
    values["all-settings"] === true
      ? rows.map((row) => row.key)
      : exact.length
        ? exact
        : rows.filter((row) => row.published).map((row) => row.key);
  const settings = [...new Set([...start, ...add, ...update])].filter(
    (key) => !remove.includes(key),
  );
  if (!settings.length)
    throw new Error("no settings to publish; name one with --add, or run `release unpublish`");
  const changed =
    values["update-all"] === true ? rows.filter((row) => row.changed).map((row) => row.key) : [];
  return {
    settings,
    update: [...new Set([...update, ...changed])].filter((key) => settings.includes(key)),
  };
}

const score = (of: Row["next"]) => (of ? `${of.passed}/${of.tasks}` : "");

function previewView(view: ReleaseView, cohort: { tasks: number; rows: Row[] }): string {
  const rows = table(cohort.rows, [
    ["SETTING", (row) => `${row.label} · ${row.reasoningLevel} · ${row.harness}`],
    ["PUBLIC", (row) => score(row.published)],
    ["NOW", (row) => score(row.next)],
    ["STATE", (row) => (!row.published ? "not public" : row.changed ? "changed" : "public")],
    ["KEY", (row) => row.key],
  ]);
  const { published, cohorts } = view.preview;
  const moved =
    published && cohorts.current && cohorts.published
      ? `\n${cohorts.current.tasks} tasks are approved now; --current-tasks scores on those.`
      : "";
  return `${cohort.tasks} tasks${moved}\n\n${rows}`;
}
