import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import type { EvaluationRun } from "../../shared/api/evaluation";
import { installGlobals } from "../../shared/test-globals";
import { ResultsStatus } from "./ResultsMarks";
import { ResultsTable } from "./ResultsTable";
import { at, credentials, errored, NOW, passed, run } from "./results-fixture";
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

test("a newer scored retry clears the configuration status without changing the blocked run", () => {
  const blocked = blockedRun();
  const retry = run("retry", { createdAt: at(1) }, [passed("task-1"), passed("task-2")]);
  const [configuration] = configurationsOf([blocked, retry], credentials, NOW);
  expect(configuration?.status).toBe("done");
  expect(
    renderToStaticMarkup(
      <ResultsStatus
        results={[...(configuration?.latest ?? []), ...(configuration?.underway ?? [])]}
      />,
    ),
  ).toContain(">Done<");
  expect(
    renderToStaticMarkup(<ResultsStatus results={configuration?.batches[0]?.results ?? []} />),
  ).toContain(">Blocked<");
});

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
    if (String(input).endsWith("/delete")) return Response.json({ ...blocked, deletedAt: at(1) });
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

    // Deletion is discoverable on the run row without expanding its task list.
    await act(async () => runToggle?.click());
    const row = container.querySelector('tr[data-run-id="blocked-1"]');
    const remove = row?.querySelector<HTMLButtonElement>('button[aria-label="Delete Run"]');
    if (!remove) throw new Error("Missing Delete Run action");
    await act(async () => remove.click());
    expect(calls).toHaveLength(1); // Opening the icon only requests confirmation.
    const confirm = [...(document.querySelector("dialog")?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "Delete Run",
    );
    if (!confirm) throw new Error("Missing Delete Run confirmation");
    await act(async () => confirm.click());
    expect(calls.at(-1)).toEqual({
      url: "/api/evaluations/blocked-test/blocked-1/delete",
      method: "POST",
    });
    expect(changed?.deletedAt).toBe(at(1));
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
    uninstall();
    await browser.happyDOM.close();
  }
});
