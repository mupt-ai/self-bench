import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { DocsChecksPage } from "./DocsChecksPage";
import { DocsResults, DocsScope } from "./DocsLayout";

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
            <Route path="run" element={<DocsChecksPage run />} />
            <Route path="results" element={<DocsResults />} />
          </Route>
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

test("Docs Checks keeps the benchmark frame across dataset, run and results", () => {
  for (const section of ["", "/run", "/results"]) {
    const html = show(section);
    expect(html).toContain('aria-label="Repository Sections"');
    expect(html).toContain('href="/docs-checks"');
    expect(html).toContain("example/sdk");
    expect(html).not.toContain("evals/docs-123");
    expect(html).not.toContain("<dialog");
    expect(html).not.toContain('type="checkbox"');
    for (const path of ["", "/run", "/results"]) expect(html).toContain(`href="${base}${path}"`);
  }
  const dataset = show("");
  expect(dataset).toContain("Add Task");
  expect(dataset).not.toContain("Documentation Paths");
  expect(dataset).not.toContain("Enable GitHub Actions");
  const run = show("/run");
  expect(run).toContain("Documentation Paths");
  expect(run).toContain("Run Check");
  expect(run).toContain("Enable GitHub Actions");
  expect(run).not.toContain("Add Task");
});
