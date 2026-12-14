import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { installGlobals } from "../../test-globals";
import { DocsChecksSetup, docsChecksPath } from "./DocsChecksSetup";
import { GroupCardList, RepositoryList } from "./RepositoryList";
import { ReposPage } from "./ReposPage";

const repo = {
  kind: "github" as const,
  fullName: "example/repo",
  defaultBranch: "main",
  private: false,
  continuous: false,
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

const group = {
  slug: "python-web",
  name: "Python Web",
  description: "",
  logo: null,
  repositories: [{ id: 1, fullName: "example/api", connected: false, tasks: 3 }],
  tasks: 3,
  updatedAt: "2026-09-18T00:00:00.000Z",
  updatedBy: "example",
};

test("the PR Benchmarks tab lists only repositories, without groups or a new group card", () => {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <RepositoryList repos={[repo]} stats={{}} onDisconnect={() => {}} onConnect={() => {}} />
    </MemoryRouter>,
  );
  expect(html).not.toContain('href="/groups/');
  expect(html).not.toContain('aria-label="New Group"');
});

test("the Groups tab lists groups linking to their pages, then the new group card", () => {
  const removed: string[] = [];
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <GroupCardList
        groups={[group]}
        onRemoveGroup={(each) => removed.push(each.slug)}
        onNewGroup={() => {}}
      />
    </MemoryRouter>,
  );
  expect(html).toContain('href="/groups/python-web"');
  expect(html).toContain("Python Web");
  expect(html).toContain("Disconnected");
  expect(html).toContain('aria-label="New Group"');
  expect(html).not.toContain('aria-label="Connect a Repository"');
  expect(removed).toEqual([]);
});

function reposPageAt(path: string) {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<Outlet context={{ org: { login: "example" }, orgs: [] }} />}>
          <Route path="/repos" element={<ReposPage />} />
          <Route path="/docs-checks" element={<ReposPage view="docs" />} />
          <Route path="/groups" element={<ReposPage view="groups" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const activeTab = (html: string) => html.match(/<a[^>]*aria-current="page"[^>]*>([A-Za-z ]+)/)?.[1];

test("Repositories exposes PR benchmarks, docs checks, and groups at their own URLs", () => {
  const repos = reposPageAt("/repos");
  expect(repos).toContain('aria-label="Repository Views"');
  expect(repos).toContain('href="/repos"');
  expect(repos).toContain('href="/groups"');
  expect(activeTab(repos)).toBe("PR Benchmarks");
  expect(repos).toContain('href="/docs-checks"');

  const docs = reposPageAt("/docs-checks");
  expect(activeTab(docs)).toBe("Docs Checks");
  expect(docs).not.toContain("New Group");
  // Docs Checks connects the same repositories as PR Benchmarks, with the same header actions.
  expect(docs).toContain("Connect Public Repo");
  expect(docs).toContain("Connect My Repo");
  expect(repos).toContain("Connect My Repo");
  expect(repos).not.toContain("New Group");

  const groups = reposPageAt("/groups");
  expect(activeTab(groups)).toBe("Groups");
  expect(groups).toContain("New Group");
  expect(groups).not.toContain("Connect My Repo");
  expect(groups).toContain('aria-label="Loading Groups"');
});

test("selecting a custom benchmark changes the task source, not the GitHub repo", async () => {
  const browser = new Window();
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <DocsChecksSetup
            org="example"
            repos={[repo]}
            custom={[{ ...repo, kind: "eval", fullName: "evals/quickstart" }]}
            onConnect={() => {}}
          />
        </MemoryRouter>,
      ),
    );
    expect(container.querySelector("pre")?.textContent).toBe(
      "dari-docs init --org 'example' --repo 'example/repo'",
    );
    const source = browser.document.querySelector("#docs-task-source");
    if (!(source instanceof browser.HTMLSelectElement))
      throw new Error("Missing task source picker");
    await act(async () => {
      source.value = "evals/quickstart";
      source.dispatchEvent(new browser.Event("change", { bubbles: true }));
    });
    expect(container.querySelector("pre")?.textContent).toBe(
      "dari-docs init --org 'example' --repo 'example/repo' --benchmark 'quickstart'",
    );
    expect(container.querySelector('a[href="/custom/quickstart"]')?.textContent).toBe("quickstart");
    expect(
      container.querySelector('a[href="https://github.com/example/repo/actions"]')?.textContent,
    ).toBe("View GitHub Actions");
  } finally {
    await act(async () => root.unmount());
    uninstall();
    await browser.happyDOM.close();
  }
});

test("Docs Checks shows PR Benchmarks' repository boxes, each opening its setup", () => {
  const render = (repos: (typeof repo)[], path = "/docs-checks") =>
    renderToStaticMarkup(
      <MemoryRouter initialEntries={[path]}>
        <DocsChecksSetup org="example" repos={repos} custom={[]} onConnect={() => {}} />
      </MemoryRouter>,
    );
  const prBenchmarks = (repos: (typeof repo)[]) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <RepositoryList repos={repos} stats={{}} onDisconnect={() => {}} onConnect={() => {}} />
      </MemoryRouter>,
    );
  // No repository: exactly PR Benchmarks' box to connect one, from the same connection.
  expect(render([])).toBe(prBenchmarks([]));
  const other = { ...repo, fullName: "example/docs" };
  const two = render([repo, other]);
  expect(two).toContain('aria-label="Connect a Repository"');
  expect(two).toContain(`href="${docsChecksPath("example/docs").replaceAll("&", "&amp;")}"`);
  expect(two).not.toContain("Set Up Docs Checks");
  const opened = render([repo, other], docsChecksPath("example/docs"));
  expect(opened).toContain("Set Up Docs Checks for");
  expect(opened).toContain(
    "dari-docs init --org &#x27;example&#x27; --repo &#x27;example/docs&#x27;",
  );
});
