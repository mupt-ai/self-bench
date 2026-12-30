import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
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
const render = (...runs: EvaluationRun[]) => renderToStaticMarkup(<DocsComparison runs={runs} />);
function rows(...runs: EvaluationRun[]) {
  return [...render(...runs).matchAll(/<tr>(.*?)<\/tr>/g)].map(([row]) =>
    row.replace(/<[^>]+>/g, ""),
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
  expect(render(baseline, snapshot("Custom", [passed("setup")]))).toBe("");
  const before = snapshot("PR 12 Before", [passed("setup")]);
  expect(render(before, snapshot("PR 13 After", [failed("setup")]))).toBe("");
  expect(render(before, { ...snapshot("PR 12 After", [failed("setup")]), model: "other" })).toBe(
    "",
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
        <DocsComparison
          runs={[
            snapshot("PR 12 After", [passed("setup")], "retry"),
            snapshot("PR 12 Before", [passed("setup")]),
            snapshot("PR 12 After", [failed("setup")]),
          ]}
        />,
      ),
    );
    expect(container.querySelector("tbody")?.textContent).toBe("setupMissingPassedInconclusive");
    const picker = container.querySelector("select");
    if (!picker) throw new Error("Missing batch selector");
    await act(async () => {
      picker.value = "check";
      picker.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    expect(container.querySelector("tbody")?.textContent).toBe("setupPassedFailedRegressed");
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
  expect(render(after, before)).toContain("0/1 → 1/1 passed");
  expect(rows(after, before)).toContain("otherPassedErrorInconclusive");
});

test("names each row by its dataset task's title", () => {
  const titles = new Map([[evaluationTaskKey("batch-1", "scenario-export"), "Export IDs"]]);
  const before = snapshot("PR 12 Before", [passed("scenario-export")]);
  const after = snapshot("PR 12 After", [passed("scenario-export")]);
  const html = renderToStaticMarkup(<DocsComparison runs={[before, after]} titles={titles} />);
  expect(html).toContain("Export IDs");
  expect(html).not.toContain("scenario-export");
});
