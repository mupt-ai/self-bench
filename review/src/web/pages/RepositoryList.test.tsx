import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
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

test("the Repositories tab lists only repositories, without groups or a new group card", () => {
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
          <Route path="/groups" element={<ReposPage view="groups" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

const activeTab = (html: string) => html.match(/<a[^>]*class="active"[^>]*>([A-Za-z]+)/)?.[1];

test("Repo Benchmarks splits repositories and groups into tabs at /repos and /groups", () => {
  const repos = reposPageAt("/repos");
  expect(repos).toContain('aria-label="Repo Benchmark Views"');
  expect(repos).toContain('href="/repos"');
  expect(repos).toContain('href="/groups"');
  expect(activeTab(repos)).toBe("Repositories");
  // The header's description is in view under it, not in a tooltip.
  expect(repos).toContain("Benchmarks mined from repositories available to example.");
  expect(repos).not.toContain('aria-label="Benchmarks mined');
  expect(repos).toContain("Connect My Repo");
  expect(repos).not.toContain("New Group");

  const groups = reposPageAt("/groups");
  expect(activeTab(groups)).toBe("Groups");
  expect(groups).toContain("New Group");
  expect(groups).not.toContain("Connect My Repo");
  expect(groups).toContain('aria-label="Loading Groups"');
});
