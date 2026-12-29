import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { installGlobals } from "../../shared/test-globals";
import { EvalsPage } from "./EvalsPage";

const authored = "evals/docs-writing-practice";
const backing = "evals/docs-0123456789abcdefabcd";

test("Custom Benchmarks shows only authored benchmarks and private imports with their own stats", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  const restore = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (async (input: string) => {
      const leaf = input.split("/").at(-1);
      switch (leaf) {
        case "repos":
          return Response.json({
            repos: [
              { kind: "eval", fullName: backing, evalPurpose: "documentation-review" },
              { kind: "eval", fullName: authored, evalPurpose: "custom" },
              {
                kind: "github",
                fullName: "example/mixed",
                prBenchmark: true,
                docsDataset: backing,
              },
            ].map((repo) => ({ ...repo, connectedAt: "2026-12-01T00:00:00Z" })),
          });
        case "task-counts":
          return Response.json({
            counts: {
              [authored]: { total: 3, accepted: 2, rejected: 1, needsReview: 0 },
              [backing]: { total: 19, accepted: 19, rejected: 0, needsReview: 0 },
            },
          });
        case "benchmarks":
          return Response.json({
            benchmarks: [
              { id: 1, name: "example/private", ref: ":private", tasks: 4, runs: 0 },
              { id: 2, name: "example/public", ref: "latest", tasks: 5, runs: 0 },
            ].map((item) => ({ ...item, status: "ready", addedAt: "2026-12-01T00:00:00Z" })),
          });
        default:
          throw new Error(`Unexpected request: ${input}`);
      }
    }) as unknown as typeof fetch,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/custom"]}>
          <Routes>
            <Route element={<Outlet context={{ org: { login: "example" } }} />}>
              <Route path="/custom" element={<EvalsPage />} />
            </Route>
          </Routes>
        </MemoryRouter>,
      ),
    );
    const links = [...container.querySelectorAll('a[aria-label^="Open "]')];
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/custom/docs-writing-practice",
      "/public/example/private",
    ]);
    expect(links[0]?.closest("li")?.textContent).toContain("Tasks2");
    expect(links[1]?.closest("li")?.textContent).toContain("Tasks4");
    expect(container.textContent).not.toContain("0123456789abcdefabcd");
  } finally {
    await act(async () => root.unmount());
    restore();
    await browser.happyDOM.close();
  }
});
