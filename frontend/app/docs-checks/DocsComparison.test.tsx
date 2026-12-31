import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { evaluationTaskKey } from "../../../src/contracts/evaluation";
import type { EvaluationRun } from "../../shared/api/evaluation";
import { installGlobals } from "../../shared/test-globals";
import { errored, passed, run, type TrialSpec } from "../evaluation/results-fixture";
import { DocsComparison } from "./DocsComparison";

function snapshot(label: string, trials: TrialSpec[], batchId = "check") {
  const name = `${label} 0123456789`;
  const environment = { id: label.endsWith("Before") ? 1 : 2, name };
  return run(
    `${batchId}-${label}`,
    { batchId, condition: { id: label, name, environment, skills: [] } },
    trials,
  );
}
const failed = (id: string) => ({ ...passed(id), rewards: { reward: 0 } });
const show = (runs: EvaluationRun[], titles = new Map<string, string>()) => (
  <MemoryRouter>
    <DocsComparison pages="/docs-checks/example/sdk" runs={runs} titles={titles} />
  </MemoryRouter>
);
const render = (...runs: EvaluationRun[]) => renderToStaticMarkup(show(runs));
function rows(...runs: EvaluationRun[]) {
  return [...render(...runs).matchAll(/<tr(?: [^>]*)?>(.*?)<\/tr>/g)].map(([row]) =>
    row.replace(/<[^>]+>/g, "").replace(/\$[\d.]+/g, ""),
  );
}

test("pairs by task rather than trial order and uses the snapshot direction, not run order", () => {
  expect(
    rows(
      snapshot("PR 12 After", [passed("fixed"), failed("broken"), passed("ok"), failed("still")]),
      snapshot("PR 12 Before", [passed("broken"), failed("fixed"), passed("ok"), failed("still")]),
    ),
  ).toEqual([
    "TaskBeforeAfterChange",
    "brokenPassedFailedRegressed",
    "fixedFailedPassedImproved",
    "okPassedPassedUnchanged",
    "stillFailedFailedUnchanged",
  ]);
});

test("errors, incomplete grades and missing source tasks never count as failures", () => {
  expect(
    rows(
      snapshot("PR 12 Before", [
        errored("crash", "sandbox unavailable"),
        passed("timeout"),
        passed("unverified"),
        passed("error-with-grade"),
        { taskId: "waiting", status: "running" },
        passed("ungraded"),
        passed("same"),
      ]),
      snapshot("PR 12 After", [
        passed("crash"),
        errored("timeout", "network timeout"),
        { ...failed("unverified"), modelVerified: false },
        { ...failed("error-with-grade"), error: "grading failed" },
        failed("waiting"),
        { ...passed("ungraded"), rewards: {} },
        { ...failed("same"), runId: "other-source" },
      ]),
    ),
  ).toEqual([
    "TaskBeforeAfterChange",
    "crashErrorPassedInconclusive",
    "timeoutPassedErrorInconclusive",
    "unverifiedPassedErrorInconclusive",
    "error-with-gradePassedErrorInconclusive",
    "waitingRunningFailedInconclusive",
    "ungradedPassedNot ScoredInconclusive",
    "samebatch-1PassedMissingInconclusive",
    "sameother-sourceMissingFailedInconclusive",
  ]);
});

test("handles the no-PR baseline but leaves unrelated and mismatched runs alone", () => {
  const baseline = run("base", { batchId: "check" }, [failed("setup")]);
  expect(rows(baseline, snapshot("With Docs", [passed("setup")]))).toEqual([
    "TaskWithout DocsWith DocsChange",
    "setupFailedPassedImproved",
  ]);
  expect(rows(baseline, snapshot("Custom", [passed("setup")]))).toEqual([]);
  const before = snapshot("PR 12 Before", [passed("setup")]);
  expect(rows(before, snapshot("PR 13 After", [failed("setup")]))).toEqual([]);
  expect(rows(before, { ...snapshot("PR 12 After", [failed("setup")]), model: "other" })).toEqual(
    [],
  );
});

test("switching batches for the same PR never fills a missing side from another check", async () => {
  const window = new Window();
  const uninstall = installGlobals({
    window,
    document: window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = window.document.createElement("div");
  const root = createRoot(container as unknown as HTMLElement);
  try {
    await act(async () =>
      root.render(
        show([
          snapshot("PR 12 After", [passed("setup")], "retry"),
          snapshot("PR 12 Before", [passed("setup"), failed("auth")]),
          snapshot("PR 12 After", [failed("setup"), passed("auth")]),
        ]),
      ),
    );
    expect(container.querySelector("tbody")?.textContent).toBe(
      "setupMissingPassed$0.500Inconclusive",
    );
    const picker = container.querySelector("select");
    if (!picker) throw new Error("Missing batch selector");
    await act(async () => {
      picker.value = "check";
      picker.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    const regressions = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Regressed1",
    );
    if (!regressions) throw new Error("Missing regressions filter or incorrect count");
    expect(container.querySelector("tbody")?.textContent).toContain(
      "authFailed$0.500Passed$0.500Improved",
    );
    await act(async () => regressions.click());
    expect(container.querySelector("tbody")?.textContent).toBe(
      "setupPassed$0.500Failed$0.500Regressed",
    );
  } finally {
    await act(async () => root.unmount());
    uninstall();
    await window.happyDOM.close();
  }
});

test("a Dari Docs batch uses its environment names, not run order", () => {
  const before = snapshot("dari-docs 123456789a #12 before", [failed("export"), passed("other")]);
  const after = snapshot("dari-docs 123456789a #12 after", [
    passed("export"),
    errored("other", "fetch failed"),
  ]);
  const html = render(after, before);
  const summary = html.match(/<dl[^>]*>(.*?)<\/dl>/)?.[1]?.replace(/<[^>]+>/g, "");
  expect(summary).toBe("Before0 / 1Model Cost: $1.00After1 / 1Model Cost: $0.500 (1/2 priced)");
  expect(rows(after, before)).toContain("otherPassedErrorInconclusive");
});

test("links the title to the source task and shows its costs in snapshot order", () => {
  const titles = new Map([[evaluationTaskKey("batch-1", "scenario-export"), "Export IDs"]]);
  const before = snapshot("PR 12 Before", [passed("scenario-export")]);
  const after = snapshot("PR 12 After", [
    passed("another"),
    { ...passed("scenario-export"), apiCostUsd: 0 },
  ]);
  const html = renderToStaticMarkup(show([before, after], titles));
  expect(html).toContain("Export IDs");
  expect(html).toContain('href="/docs-checks/example/sdk/tasks/batch-1/scenario-export"');
  expect(html.replace(/<[^>]+>/g, "")).toContain("Export IDsPassed$0.500Passed$0.0000Unchanged");
});
