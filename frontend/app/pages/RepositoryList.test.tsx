import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { installGlobals } from "../../shared/test-globals";
import { DocsChecksSetup, docsChecksPath } from "./DocsChecksSetup";
import { RepositoryList } from "./RepositoryList";
import { ReposPage } from "./ReposPage";

const repo = {
  kind: "github" as const,
  fullName: "example/repo",
  defaultBranch: "main",
  private: false,
  continuous: false,
  prBenchmark: true,
  docsCheck: true,
  codeReview: false,
  docsDataset: "evals/docs-123",
  connectedBy: "example",
  connectedAt: "2026-09-18T00:00:00.000Z",
};

test("connected repositories link to their page with task stats beside the connect card", () => {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RepositoryList
        repos={[repo]}
        stats={{ "example/repo": { tasks: 4, needsReview: 2, lastPr: 18 } }}
        onDisconnect={() => {}}
        onConnect={() => {}}
      />
    </MemoryRouter>,
  );
  expect(html).toContain('href="/repos/example/repo"');
  expect(html).toContain('aria-label="Open example/repo"');
  expect(html).toContain("example/repo");
  expect(html).toContain("Tasks");
  expect(html).toContain("Needs Review");
  expect(html).toContain("Last PR");
  expect(html).toContain("#18");
  expect(html).toContain('aria-label="Actions for example/repo"');
  expect(html).toContain('aria-label="Connect a Repository"');
});

test("an empty list still offers the connect card", () => {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RepositoryList repos={[]} stats={{}} onDisconnect={() => {}} onConnect={() => {}} />
    </MemoryRouter>,
  );
  expect(html).toContain('aria-label="Connect a Repository"');
});

function reposPageAt(path: string) {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<Outlet context={{ org: { login: "example" }, orgs: [] }} />}>
          <Route path="/repos" element={<ReposPage />} />
          <Route path="/docs-checks" element={<ReposPage view="docs" />} />
          <Route path="/code-review" element={<ReposPage view="review" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const activeTab = (html: string) => html.match(/<a[^>]*aria-current="page"[^>]*>([A-Za-z ]+)/)?.[1];

test("Repositories exposes code generation, code review and documentation review at their own URLs, without groups", () => {
  const repos = reposPageAt("/repos");
  expect(repos).toContain('aria-label="Repository Views"');
  expect(repos).toContain('href="/repos"');
  expect(repos).toContain("tasks from merged pull requests");
  expect(repos).toContain('href="/docs-checks"');
  expect(repos).not.toContain("Group");
  expect(activeTab(repos)).toBe("Code Generation");

  const docs = reposPageAt("/docs-checks");
  expect(activeTab(docs)).toBe("Documentation Review");
  expect(docs).toContain("your docs help agents use your tool in another project");
  // Documentation Review connects repositories to its own list, with the same header actions.
  expect(docs).toContain("Connect Public Repo");
  expect(docs).toContain("Connect My Repo");
  expect(repos).toContain("Connect My Repo");

  expect(repos).toContain('href="/code-review"');
  const review = reposPageAt("/code-review");
  expect(activeTab(review)).toBe("Code Review");
  expect(review).toContain("Benchmark code reviewers");
  expect(review).toContain("Connect My Repo");
});

test("Documentation Review shows its repositories as boxes, each opening its benchmark", () => {
  const render = (repos: (typeof repo)[], path = "/docs-checks") =>
    renderToStaticMarkup(
      <MemoryRouter initialEntries={[path]}>
        <DocsChecksSetup repos={repos} onConnect={() => {}} />
      </MemoryRouter>,
    );
  const prBenchmarks = (repos: (typeof repo)[]) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <RepositoryList repos={repos} stats={{}} onDisconnect={() => {}} onConnect={() => {}} />
      </MemoryRouter>,
    );
  // No repository: exactly Code Generation's box to connect one.
  expect(render([])).toBe(prBenchmarks([]));
  const other = { ...repo, fullName: "example/docs" };
  expect(render([repo])).not.toContain("<dialog");
  const two = render([repo, other]);
  expect(two).toContain('aria-label="Connect a Repository"');
  expect(two).toContain(`href="${docsChecksPath("example/docs").replaceAll("&", "&amp;")}"`);
  expect(two).not.toContain("Set Up");
  expect(two).toContain('aria-label="Open example/docs"');
  expect(two).toContain('href="/docs-checks/example/docs"');
});

test("Code Generation, Documentation Review, and Code Review each list and count only their own repositories", async () => {
  const browser = new Window();
  const connected = [
    { ...repo, fullName: "example/benchmark-only", docsCheck: false },
    { ...repo, fullName: "example/benchmark-two", docsCheck: false },
    { ...repo, fullName: "example/docs-only", prBenchmark: false },
    { ...repo, fullName: "example/both" },
    {
      ...repo,
      fullName: "example/reviewed",
      prBenchmark: false,
      docsCheck: false,
      codeReview: true,
    },
  ];
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (async (input: string) => {
      const url = String(input);
      if (url === "/api/orgs/example/repos") return Response.json({ repos: connected });
      if (url === "/api/orgs/example/code-review-counts")
        return Response.json({
          counts: { "example/reviewed": { cases: 7, needsReview: 4, approved: 3 } },
        });
      return Response.json({ counts: {} });
    }) as unknown as typeof fetch,
  });
  const mounted: Root[] = [];
  const show = async (path: string) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    mounted.push(root);
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route element={<Outlet context={{ org: { login: "example" }, orgs: [] }} />}>
              <Route path="/repos" element={<ReposPage />} />
              <Route path="/docs-checks" element={<ReposPage view="docs" />} />
              <Route path="/code-review" element={<ReposPage view="review" />} />
            </Route>
          </Routes>
        </MemoryRouter>,
      ),
    );
    await act(async () => {});
    return {
      names: () =>
        [...container.querySelectorAll('a[aria-label^="Open "]')].map((link) =>
          link.getAttribute("aria-label")?.replace(/^Open /, ""),
        ),
      stats: () => [...container.querySelectorAll("dl > div")].map((stat) => stat.textContent),
      tabs: () =>
        [...container.querySelectorAll('nav[aria-label="Repository Views"] a')].map(
          (tab) => tab.textContent,
        ),
    };
  };
  try {
    const benchmarks = await show("/repos");
    expect(benchmarks.names()).toEqual([
      "example/benchmark-only",
      "example/benchmark-two",
      "example/both",
    ]);
    expect(benchmarks.tabs()).toEqual([
      "Code Generation3",
      "Code Review1",
      "Documentation Review2",
    ]);

    const docs = await show("/docs-checks");
    expect(docs.names()).toEqual(["example/docs-only", "example/both"]);

    const review = await show("/code-review");
    expect(review.names()).toEqual(["example/reviewed"]);
    expect(review.stats()).toEqual(["Cases7", "Needs Review4", "Approved3"]);
    expect(docs.tabs()).toEqual(["Code Generation3", "Code Review1", "Documentation Review2"]);
  } finally {
    for (const root of mounted) await act(async () => root.unmount());
    uninstall();
    await browser.happyDOM.close();
  }
});
