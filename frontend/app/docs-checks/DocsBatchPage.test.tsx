import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { installGlobals } from "../../shared/test-globals";
import { BatchPage } from "../batches/BatchPage";
import { DocsScope } from "./DocsLayout";

test("a batch with generated tasks shows them beside the tasks still to choose, reading its discovery once", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  let discoveryReads = 0;
  const job = {
    id: "j1",
    paths: "docs",
    fileCount: 12,
    createdAt: 1,
    status: "ready",
    submitted: [1],
    pending: [],
    taskRuns: ["run-1"],
    count: 1,
    version: 2,
    model: "gpt",
    sandbox: "modal",
    suggestions: ["Send a Message", "Read a Thread"].map((title) => ({
      title,
      description: `${title} from the docs`,
      difficulty: "easy",
    })),
  };
  const restore = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    localStorage: browser.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string) => {
      if (url.endsWith("/repos"))
        return Response.json({ repos: [{ kind: "eval", fullName: "evals/docs-12" }] });
      if (url.endsWith("/docs-suggestions")) return Response.json({ jobs: [job] });
      if (url.endsWith("/docs-suggestions/j1")) {
        discoveryReads++;
        return Response.json(job);
      }
      if (url.endsWith("/tasks"))
        return Response.json({
          tasks: [
            {
              runId: "run-1",
              taskId: "send",
              state: "needs_review",
              difficulty: "easy",
              title: "Send a Message",
            },
          ],
        });
      return Response.json({ credentials: [], runs: [] });
    },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/docs-checks/acme/sdk/batches/j1"]}>
          <Routes>
            <Route element={<Outlet context={{ org: { login: "acme" }, orgs: [] }} />}>
              <Route
                path="docs-checks/:owner/:name"
                element={<DocsScope org="acme" dataset="evals/docs-12" />}
              >
                <Route path="batches/:batchId" element={<BatchPage />} />
              </Route>
            </Route>
          </Routes>
        </MemoryRouter>,
      ),
    );
    for (let i = 0; i < 4; i++)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    expect(discoveryReads).toBe(1);
    const row = container.querySelector('[aria-label="Batch Tasks"] a');
    expect(row?.getAttribute("href")).toBe("/docs-checks/acme/sdk/tasks/run-1/send");
    expect(row?.textContent).toContain("Needs Review");
    // The task already generated is no longer offered; the other one still is.
    const ideas = container.querySelector('[aria-label="Discovered Tasks"]');
    expect(ideas?.textContent).toContain("Read a Thread");
    expect(ideas?.textContent).not.toContain("Send a Message");
    expect(container.querySelector("h1")?.textContent).toContain("Needs Review");
  } finally {
    await act(async () => root.unmount());
    restore();
    await browser.happyDOM.close();
  }
});
