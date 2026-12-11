import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { installGlobals } from "../../test-globals";
import { ReposPage } from "./ReposPage";

const base = "/api/orgs/team";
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
  // The repositories fail to load; the groups load.
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input) => {
    const path = String(input);
    if (path === `${base}/groups`) return Response.json({ groups: [group], repositories: [] });
    return Response.json({ error: "Repositories are unavailable." }, { status: 500 });
  }) as typeof globalThis.fetch);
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

async function render(path: string) {
  const org = { login: "team", kind: "org" as const, role: "admin" as const };
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<Outlet context={{ org, orgs: [org] }} />}>
            <Route path="/repos" element={<ReposPage />} />
            <Route path="/groups" element={<ReposPage view="groups" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    ),
  );
}

async function waitForText(text: string) {
  const deadline = Date.now() + 3_000;
  while (!container.textContent?.includes(text) && Date.now() < deadline)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
  expect(container.textContent).toContain(text);
}

test("a failed repositories request shows on the Repositories tab only", async () => {
  await render("/groups");
  await waitForText("Python Web");
  expect(container.textContent).not.toContain("Repositories are unavailable.");

  await act(async () => root.unmount());
  root = createRoot(container);
  await render("/repos");
  await waitForText("Repositories are unavailable.");
  expect(container.textContent).not.toContain("Python Web");
});
