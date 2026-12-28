import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { settingsTable } from "../../../src/api/site-body";
import type { PublicSetting } from "../../shared/lib/results-contract";
import { ModelTable } from "./ModelTable";

test("ModelTable headers and scores stay in lockstep with SSR settingsTable", () => {
  const complete: PublicSetting = {
    id: "complete|codex|high",
    model: { catalogId: "complete", name: "openai/complete", label: "Complete Model" },
    harness: "codex",
    reasoningLevel: "high",
    provider: "openai",
    custom: false,
    tasks: 20,
    passed: 5,
    accuracy: 25,
    costPerTaskUsd: 1.5,
    totalCostUsd: 15,
    costedTasks: 10,
    minutesPerTask: 90,
    onFrontier: true,
  };
  const ssr = settingsTable([complete]);
  const ui = renderToStaticMarkup(<ModelTable settings={[complete]} />);
  const ssrHeaders = [...ssr.matchAll(/<th scope="col">([^<]+)<\/th>/g)].map((m) => m[1]);
  const uiHeaders = [...ui.matchAll(/<th[^>]*>(?:<button[^>]*>)?([^<]+)/g)].map((m) =>
    m[1]?.trim(),
  );
  expect(uiHeaders).toEqual(ssrHeaders);
  expect(ui).toContain("25%");
  expect(ssr).toContain("25%");
  expect(ui).toContain("1.5 h");
  expect(ssr).toContain("1.5 h");
});
