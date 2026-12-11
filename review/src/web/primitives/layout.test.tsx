import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PageHeader, SectionHeader } from "./layout";

const sentence = "Save a change to an agent once, then run any tasks with and without it.";

test("a page header shows its description under the title, not in a tooltip", () => {
  const markup = renderToStaticMarkup(<PageHeader title="Harnesses" description={sentence} />);
  expect(markup).toMatch(/<h1[^>]*>Harnesses<\/h1><p[^>]*>Save a change/);
  expect(markup.match(/Save a change/g)).toHaveLength(1);
});

test("a section header keeps its description in a tooltip", () => {
  const markup = renderToStaticMarkup(<SectionHeader title="Runs" description={sentence} />);
  expect(markup).toContain(">Runs</h2>");
  expect(markup).not.toMatch(/<p[^>]*>Save a change/);
});
