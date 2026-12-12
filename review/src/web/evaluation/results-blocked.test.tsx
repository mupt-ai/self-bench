import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { installGlobals } from "../../test-globals";
import type { EvaluationRun } from "./api";
import { ResultsStatus } from "./ResultsMarks";
import { ResultsTable } from "./ResultsTable";
import { at, credentials, errored, NOW, run } from "./results-fixture";
import { configurationsOf } from "./results-model";

const blockedRun = (): EvaluationRun =>
  run(
    "blocked-1",
    {
      status: "running",
      blocked: {
        category: "judge",
        reason: "Judge API returned HTTP 424 Failed Dependency",
        blockedAt: at(10),
        failedTrialIndex: 0,
        retryableGradingCount: 1,
        transient: false,
      },
    },
    [
      errored("task-1", "Judge API returned HTTP 424 Failed Dependency"),
      { taskId: "task-2", status: "queued" },
    ],
  );

test("a blocked live run shows Blocked status, explicit reason, and Resume Run button", async () => {
  const blocked = blockedRun();
  const [configuration] = configurationsOf([blocked], credentials, NOW);
  const statusHtml = renderToStaticMarkup(
    <ResultsStatus results={configuration?.batches[0]?.results ?? []} />,
  );
  expect(statusHtml).toContain(">Blocked<");
  expect(statusHtml).toContain("text-destructive");

  const browser = new Window({ url: "https://selfbench.test/repos/o/r/results" });
  const calls: { url: string; method?: string }[] = [];
  const originalFetch = globalThis.fetch;
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), ...(init?.method ? { method: init.method } : {}) });
    const { blocked: _, ...resumed } = blocked;
    return Response.json(resumed, { status: 202 });
  }) as typeof fetch;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let changed: EvaluationRun | undefined;
  try {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <ResultsTable
            runs={[blocked]}
            credentials={credentials}
            baseUrl="/api/evaluations/blocked-test"
            pages="/repos/o/r"
            onChanged={(next) => {
              changed = next;
            }}
          />
        </MemoryRouter>,
      ),
    );
    // Open configuration row, then open run row.
    const configToggle = container.querySelector<HTMLButtonElement>('button[title="Show Runs"]');
    expect(configToggle).not.toBeNull();
    await act(async () => configToggle?.click());
    const runToggle = container.querySelector<HTMLButtonElement>(
      'tr[data-run-id="blocked-1"] button[title="Show Tasks"]',
    );
    expect(runToggle).not.toBeNull();
    await act(async () => runToggle?.click());

    expect(container.textContent).toContain(
      "Blocked: Judge API returned HTTP 424 Failed Dependency",
    );
    expect(container.textContent).toContain("1 trial preserved for grading retry.");
    const resumeButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Resume Run",
    );
    expect(resumeButton).toBeDefined();
    await act(async () => resumeButton?.click());
    expect(calls).toEqual([
      { url: "/api/evaluations/blocked-test/blocked-1/resume", method: "POST" },
    ]);
    expect(changed?.blocked).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
    uninstall();
    await browser.happyDOM.close();
  }
});
