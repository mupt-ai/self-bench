import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { CodeReviewPages } from "./CodeReviewLayout";
import { CodeReviewDatasetPage } from "./DatasetPage";
import { CodeReviewResultsPage } from "./ResultsPage";
import { CodeReviewRunPage } from "./RunPage";

const base = "/code-review/example/sdk";

test("Code Review keeps its own frame across dataset, run and results, apart from the PR benchmark", () => {
  for (const section of ["", "/run", "/results"]) {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={[base + section]}>
        <Routes>
          <Route element={<Outlet context={{ org: { login: "example" }, orgs: [] }} />}>
            <Route
              path="code-review/:owner/:name"
              element={
                <CodeReviewPages
                  org="example"
                  repo="example/sdk"
                  repository={{ defaultBranch: "trunk", private: true }}
                />
              }
            >
              <Route index element={<CodeReviewDatasetPage />} />
              <Route path="run" element={<CodeReviewRunPage />} />
              <Route path="results" element={<CodeReviewResultsPage />} />
            </Route>
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    expect(html).toContain('href="/code-review"');
    expect(html.match(/<h1/g)).toHaveLength(1);
    for (const path of ["", "/run", "/results"]) expect(html).toContain(`href="${base}${path}"`);
    expect(html).not.toContain('href="/repos');
    expect(html.includes(`href="${base}/batches"`)).toBe(!section);
    if (!section) {
      expect(html).toContain('aria-label="History"');
      expect(html).toContain("Generate Batch");
      expect(html).toContain("trunk");
      expect(html).toContain("Private");
      expect(html).toContain('aria-haspopup="dialog"');
      expect(html).not.toContain(`href="${base}/add-prs"`);
      expect(html).toContain("Search Tasks");
      expect(html).not.toMatch(/Evidence Source|Temporal|pytest|In Progress/);
    }
  }
});
