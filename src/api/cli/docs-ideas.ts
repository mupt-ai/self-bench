import { readFile } from "node:fs/promises";
import { docsPaths } from "../../contracts/docs-checks.js";
import { type DocsIdea, editedIdeas, NO_SUGGESTIONS } from "../../contracts/docs-suggestions.js";
import { flag, type Values } from "./args.js";
import { ask, interactive } from "./tui.js";

function chooseIdeas(ideas: DocsIdea[], pick: string) {
  const indices = [...new Set(pick.split(",").map((value) => value.trim()))];
  return indices.map((index) => {
    const item = ideas[Number(index) - 1];
    if (!/^[1-5]$/.test(index) || !item)
      throw new Error(`Choose task numbers from 1 to ${ideas.length}, separated by commas.`);
    return item;
  });
}

export async function savedIdeas(values: Values, repo: string, paths: string) {
  const file = flag(values, "from");
  const pick = flag(values, "pick");
  if (!file || !pick || values.title || values.difficulty)
    throw new Error("Use --from FILE --pick 1,2 without a title or difficulty.");
  const input = JSON.parse(await readFile(file, "utf8"));
  const normalized = (value: string) => docsPaths(value).sort().join(",");
  if (
    typeof input?.repo !== "string" ||
    input.repo.toLowerCase() !== repo.toLowerCase() ||
    typeof input.paths !== "string" ||
    normalized(input.paths) !== normalized(paths)
  )
    throw new Error("Use the same repository and --paths as the suggestions.");
  const ideas = editedIdeas.safeParse(input.suggestions);
  if (!ideas.success)
    throw new Error(
      "Expected 1–5 tasks with a title, description and difficulty in the suggestions file.",
    );
  return chooseIdeas(ideas.data, pick);
}

export const renderIdeas = (ideas: DocsIdea[]) =>
  !ideas.length
    ? NO_SUGGESTIONS
    : ideas
        .map((idea, i) => `${i + 1}. ${idea.title} (${idea.difficulty})\n   ${idea.description}`)
        .join("\n\n");

export async function selectIdeas(values: Values, ideas: DocsIdea[]) {
  if (!ideas.length || values.json || !interactive() || !process.stdout.isTTY || process.env.CI)
    return [];
  const pick = await ask("Docs Checks", "Which tasks should SelfBench generate?", {
    details: renderIdeas(ideas).split("\n"),
    placeholder: "1,3 or Esc to skip",
    submit: async (value) => {
      chooseIdeas(ideas, value);
    },
  });
  return pick ? chooseIdeas(ideas, pick) : [];
}
