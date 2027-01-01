import { expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import type { ReviewBatch } from "../../../src/code-review/batch";
import { VALIDATIONBENCH_PROTOCOL } from "../../../src/code-review/scoring";
import { installGlobals } from "../../shared/test-globals";
import { BatchHistoryPage } from "../batches/BatchHistoryPage";
import { BatchPage } from "../batches/BatchPage";
import { CodeReviewPages } from "./CodeReviewLayout";
import { CodeReviewDatasetPage } from "./DatasetPage";

const path = "/code-review/example/app";
const api = "/api/orgs/example/repos/example/app/code-review";
const id = "0f6a3c1e-2b4d-4e5f-8a9b-1c2d3e4f5a6b";
const verified = "c".repeat(64);

test("a running batch shows on the Dataset, and its page opens each verified task and says why others did not qualify", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    Event: browser.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const batch: ReviewBatch = {
    id,
    startedAt: "2026-12-30T12:00:00Z",
    startedBy: "ada",
    limit: 5,
    phase: "verification",
    fixes: 12,
    read: 9,
    skipped: [
      { pull: 61, reason: "Does not correct a bug" },
      { pull: 62, reason: "Does not correct a bug" },
      { pull: 63 },
    ],
    originals: [
      { pull: 42, status: "task", caseId: verified },
      { pull: 43, status: "rejected", reason: "No verified P0 or P1 regression" },
      { pull: 44, status: "checking" },
    ],
  };
  const cancelled: string[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    if (input === api)
      return Response.json({
        runs: [],
        cases: [
          {
            id: verified,
            pullNumber: 42,
            protocol: VALIDATIONBENCH_PROTOCOL,
            headSha: "b".repeat(40),
            baseSha: "a".repeat(40),
            state: "needs_review",
            revision: "initial",
            provenance: [],
            bugs: [
              {
                title: "Pagination Skips Results",
                path: "pages.ts",
                line: 4,
                id: "bug",
                severity: "P1",
              },
            ],
          },
        ],
      });
    if (input === `${api}/batches`) return Response.json({ batches: [batch] });
    if (input === `${api}/batches/${id}/cancel` && init?.method === "POST") {
      cancelled.push(id);
      return Response.json({ id }, { status: 202 });
    }
    throw new Error(`Unexpected request: ${input}`);
  }) as typeof globalThis.fetch);
  const link = (text: string) =>
    [...container.querySelectorAll("a")].find((a) => a.textContent?.includes(text));
  const button = (text: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
  try {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route element={<Outlet context={{ org: { login: "example" }, orgs: [] }} />}>
              <Route
                path="code-review/:owner/:name"
                element={<CodeReviewPages org="example" repo="example/app" />}
              >
                <Route index element={<CodeReviewDatasetPage />} />
                <Route path="batches" element={<BatchHistoryPage />} />
                <Route path="batches/:batchId" element={<BatchPage />} />
              </Route>
            </Route>
          </Routes>
        </MemoryRouter>,
      ),
    );
    // One batch at a time: the running one is shown instead of a second start.
    expect(button("Generate Batch")?.disabled).toBe(true);
    const active = container.querySelector('[aria-label="Active Batches"]');
    expect(active?.textContent).toContain("Verifying");
    expect(active?.textContent).toContain("3 Found · 1 Verified");
    expect(container.textContent).not.toMatch(/Choose a Decision|Save Decisions/);

    await act(async () => link("View Progress")?.click());
    const task = link("PR #42 · Pagination Skips Results");
    expect(task?.getAttribute("href")).toBe(`${path}/tasks/${verified}`);
    expect(task?.textContent).toContain("Verified");
    const rows = container.querySelector('[aria-label="Batch Tasks"]');
    expect(rows?.textContent).toContain("No verified P0 or P1 regression");
    expect(link("PR #43")).toBeUndefined();
    const skipped = container.querySelector('[aria-label="Fixes Not Traced"]');
    expect(skipped?.textContent).toContain("Does not correct a bug2 Fixes");
    expect(skipped?.textContent).toContain("Could not be read1 Fix");
    expect(container.textContent).toContain("9/12 Fixes Read");

    await act(async () => button("Cancel Batch")?.click());
    await act(async () =>
      [...container.querySelectorAll("button")]
        .filter((b) => b.textContent?.trim() === "Cancel Batch")
        .at(-1)
        ?.click(),
    );
    expect(cancelled).toEqual([id]);

    await act(async () => link("Back to History")?.click());
    expect(container.querySelector("h1")?.textContent).toBe("History");
    expect(link("Batch 0f6a3c1e")?.textContent).toContain("ada");
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
    uninstall();
    await browser.happyDOM.close();
  }
});
