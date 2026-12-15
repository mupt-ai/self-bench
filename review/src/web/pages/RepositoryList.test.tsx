import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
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
  prBenchmark: true,
  docsCheck: true,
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
  // Docs Checks connects repositories to its own list, with the same header actions.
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
  const copied: string[] = [];
  const uninstall = installGlobals({
    HTMLElement: browser.HTMLElement,
    navigator: { clipboard: { writeText: async (text: string) => copied.push(text) } },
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
        <MemoryRouter initialEntries={[docsChecksPath(repo.fullName)]}>
          <DocsChecksSetup
            org="example"
            repos={[{ ...repo, prBenchmark: false }]}
            custom={[{ ...repo, kind: "eval", fullName: "evals/quickstart" }]}
            onConnect={() => {}}
          />
        </MemoryRouter>,
      ),
    );
    expect(container.querySelector("pre")?.textContent).toBe(
      "dari-docs init --org 'example' --repo 'example/repo'",
    );
    expect(container.querySelector('a[href="/repos/example/repo"]')).not.toBeNull();
    const copy = async () => {
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy Command"]',
      );
      if (!button) throw new Error("Missing copy button");
      await act(async () => button.click());
      expect(copied.pop()).toBe(container.querySelector("pre")?.textContent);
    };
    await copy();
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
    await copy();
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

test("Docs Checks shows its repositories as boxes, each opening its setup", () => {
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
  // No repository: exactly PR Benchmarks' box to connect one.
  expect(render([])).toBe(prBenchmarks([]));
  const other = { ...repo, fullName: "example/docs" };
  expect(render([repo])).not.toContain("<dialog");
  const two = render([repo, other]);
  expect(two).toContain('aria-label="Connect a Repository"');
  expect(two).toContain(`href="${docsChecksPath("example/docs").replaceAll("&", "&amp;")}"`);
  expect(two).not.toContain("Set Up Docs Checks");
  const opened = render([repo, other], docsChecksPath("example/docs"));
  expect(opened).toContain("<dialog");
  expect(opened).toContain("Set Up Docs Checks for");
  expect(opened).toContain('href="/custom"');
  expect(opened.replace(/<[^>]+>/g, "")).toContain(
    "dari-docs init --org &#x27;example&#x27; --repo &#x27;example/docs&#x27;",
  );
});

test("PR Benchmarks and Docs Checks each list and count only their own repositories", async () => {
  const browser = new Window();
  const connected = [
    { ...repo, fullName: "example/benchmark-only", docsCheck: false },
    { ...repo, fullName: "example/benchmark-two", docsCheck: false },
    { ...repo, fullName: "example/docs-only", prBenchmark: false },
    { ...repo, fullName: "example/both" },
  ];
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (async (input: string) => {
      const url = String(input);
      if (url === "/api/orgs/example/repos") return Response.json({ repos: connected });
      if (url.includes("/groups")) return Response.json({ groups: [], repositories: [] });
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
            </Route>
          </Routes>
        </MemoryRouter>,
      ),
    );
    await act(async () => {});
    return {
      names: () =>
        [...container.querySelectorAll('a[aria-label^="Open "], a[aria-label^="Set Up "]')].map(
          (link) => link.getAttribute("aria-label")?.replace(/^(Open|Set Up) /, ""),
        ),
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
    expect(benchmarks.tabs()).toEqual(["PR Benchmarks3", "Docs Checks2", "Groups0"]);

    const docs = await show("/docs-checks");
    expect(docs.names()).toEqual(["example/docs-only", "example/both"]);
    expect(docs.tabs()).toEqual(["PR Benchmarks3", "Docs Checks2", "Groups0"]);
  } finally {
    for (const root of mounted) await act(async () => root.unmount());
    uninstall();
    await browser.happyDOM.close();
  }
});
