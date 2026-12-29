import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { installGlobals } from "../../shared/test-globals";
import { ReleaseGate } from "./ReleaseGate";
import { ReleasePage } from "./ReleasePage";

const group = {
  slug: "python-web",
  name: "Python Web",
  description: "",
  logo: null,
  repositories: [{ id: 1, fullName: "team/api", connected: true, tasks: 3 }],
  tasks: 3,
  updatedAt: "2026-09-18T00:00:00.000Z",
  updatedBy: "team",
};

const repo = (fullName: string, extra: object = {}) => ({
  kind: "github",
  fullName,
  prBenchmark: true,
  private: false,
  ...extra,
});

let browser: Window;
let root: Root;
let container: HTMLDivElement;
let restore: () => void;

beforeEach(() => {
  browser = new Window({ url: "https://selfbench.test" });
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    navigator: browser.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path.endsWith("/groups")) return Response.json({ groups: [group], repositories: [] });
    if (path.endsWith("/benchmarks"))
      return Response.json({
        benchmarks: [
          { name: "harbor/terminal-bench", ref: "registry", status: "ready" },
          { name: "private", ref: ":private", status: "ready" },
          { name: "harbor/adding", ref: "registry", status: "adding" },
        ],
      });
    return Response.json({
      repos: [
        repo("team/api"),
        repo("team/secret", { private: true }),
        repo("team/docs", { prBenchmark: false }),
        { kind: "eval", fullName: "evals/data-bugs" },
        { kind: "eval", fullName: "evals/docs-internal", evalPurpose: "documentation-review" },
      ],
    });
  }) as unknown as typeof globalThis.fetch);
  restore = () => {
    fetch.mockRestore();
    uninstall();
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  restore();
  await browser.happyDOM.close();
});

async function render(canRelease: boolean) {
  const org = { login: "team", kind: "org" as const, role: "admin" as const, canRelease };
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/releases"]}>
        <Routes>
          <Route element={<Outlet context={{ org, orgs: [org] }} />}>
            <Route
              path="/releases"
              element={
                <ReleaseGate>
                  <ReleasePage />
                </ReleaseGate>
              }
            />
            <Route path="/repos" element={<p>Repositories page</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
}

const href = (label: string) =>
  container.querySelector(`a[aria-label="${label}"]`)?.getAttribute("href");

test("a workspace that may release finds everything to release on the Release page", async () => {
  await render(true);
  expect(href("Open Python Web")).toBe("/groups/python-web");
  expect(container.querySelector('button[aria-label="New Group"]')).not.toBeNull();
  expect(href("Public Results for team/api")).toBe("/releases/repos/team/api");
  expect(href("Public Results for harbor/terminal-bench")).toBe(
    "/releases/public/harbor/terminal-bench",
  );
  expect(href("Public Results for data-bugs")).toBe("/releases/custom/data-bugs");
  // No release targets for private or unfinished imports, private repos, or Documentation Review.
  for (const name of ["team/secret", "team/docs", "docs-internal", "private", "harbor/adding"])
    expect(href(`Public Results for ${name}`)).toBeUndefined();
  expect(container.textContent).toContain("Private");
});

test("any other workspace is sent to its repositories", async () => {
  await render(false);
  expect(container.textContent).toContain("Repositories page");
  expect(container.textContent).not.toContain("Python Web");
});
