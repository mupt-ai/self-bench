import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { settingsTable } from "../../../../src/api/site-body";
import type { PublicSetting } from "../contract";
import { ModelTable } from "./ModelTable";

test("ModelTable headers and cohort breakdowns stay in lockstep with SSR settingsTable", () => {
  const partial: PublicSetting = {
    id: "partial|codex|high",
    model: { catalogId: "partial", name: "openai/partial", label: "Partial Model" },
    harness: "codex",
    reasoningLevel: "high",
    provider: "openai",
    custom: false,
    tasks: 20,
    passed: 5,
    attempted: 12,
    graded: 10,
    errors: 1,
    unpriced: 1,
    accuracy: 25,
    costPerTaskUsd: 1.5,
    totalCostUsd: 15,
    costedTasks: 10,
    minutesPerTask: 90,
    onFrontier: true,
  };
  const ssr = settingsTable([partial]);
  const ui = renderToStaticMarkup(<ModelTable settings={[partial]} />);
  const ssrHeaders = [...ssr.matchAll(/<th scope="col">([^<]+)<\/th>/g)].map((m) => m[1]);
  const uiHeaders = [...ui.matchAll(/<th[^>]*>(?:<button[^>]*>)?([^<]+)/g)].map((m) =>
    m[1]?.trim(),
  );
  expect(uiHeaders).toEqual(ssrHeaders);
  expect(ui).toContain("10/20 graded · 1 error · 1 unpriced");
  expect(ssr).toContain("10/20 graded · 1 error · 1 unpriced");
  expect(ui).toContain("1.5 h");
  expect(ssr).toContain("1.5 h");
});
