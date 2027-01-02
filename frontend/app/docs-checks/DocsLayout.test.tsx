import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { BatchState } from "../batches/presentation";
import { DocsChecksPage, DocsRunPage } from "./DocsChecksPage";
import { DocsScope } from "./DocsLayout";
import { DocsResults } from "./DocsResults";
import { docsBatchState } from "./docs-batches";

const base = "/docs-checks/example/sdk";
function show(section: string) {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[base + section]}>
      <Routes>
        <Route element={<Outlet context={{ org: { login: "example" }, orgs: [] }} />}>
          <Route
            path="docs-checks/:owner/:name"
            element={<DocsScope org="example" dataset="evals/docs-123" />}
          >
            <Route index element={<DocsChecksPage />} />
            <Route path="add-task" element={<DocsChecksPage adding />} />
            <Route path="run" element={<DocsRunPage />} />
            <Route path="results" element={<DocsResults />} />
          </Route>
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

test("Documentation Review keeps the benchmark frame across dataset, run and results", () => {
  for (const section of ["", "/run", "/results"]) {
    const html = show(section);
    expect(html).toContain('aria-label="Repository Sections"');
    expect(html).toContain('href="/docs-checks"');
    expect(html).toContain("example/sdk");
    expect(html).not.toContain("Batch Generation");
    expect(html.split('aria-label="Repository Sections"')[1]?.split("</nav>")[0]).not.toContain(
      "/batches",
    );
    expect(html).not.toContain("evals/docs-123");
    expect(html).not.toContain("<dialog");
    expect(html).not.toContain('type="checkbox"');
    for (const path of ["", "/run", "/results"]) expect(html).toContain(`href="${base}${path}"`);
  }
  const dataset = show("");
  expect(dataset).toContain("Add Custom Task");
  expect(dataset).toContain("Generate Batch");
  expect(dataset).toContain('aria-haspopup="dialog"');
  expect(dataset).toContain('aria-label="History"');
  expect(dataset).toContain(`href="${base}/batches"`);
  expect(dataset).not.toContain('aria-label="Documentation"');
  expect(dataset).not.toContain("Enable GitHub Actions");
  expect(dataset).toContain(`href="${base}/add-task"`);
  const add = show("/add-task");
  expect(add).not.toContain("<dialog");
  for (const label of ["Describe Task", "Configure Generation", 'aria-label="Documentation"'])
    expect(add).toContain(label);
  expect(add).not.toContain("Attachments");
  expect(add).not.toContain("Task Kind");
  const run = show("/run");
  expect(run).toContain('aria-label="Documentation"');
  expect(run).toContain("Run All Tasks");
  expect(run).toContain("Enable GitHub Actions");
  expect(run).not.toContain("Add Tasks");
});

test("batch history and detail distinguish removed tasks from completion and loading", () => {
  const state = (ids: string[], loaded = true, error = "") => {
    const shown = docsBatchState(
      { status: "ready", taskRuns: ["a", "b"] },
      ids.map((runId) => ({ runId, state: "accepted" as const })),
      { loaded, error },
    );
    return renderToStaticMarkup(<BatchState phase={shown.phase} label={shown.phaseLabel} />);
  };
  expect(state([], false)).toContain("Loading Status");
  expect(state([], true, "offline")).toContain("Status Unavailable");
  expect(state([])).toContain("Tasks Removed");
  expect(state(["a"])).toContain("Tasks Missing");
  expect(state(["a", "b"])).toContain("Complete");
});
