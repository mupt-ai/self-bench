import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { installGlobals } from "../../shared/test-globals";
import { Releases } from "./ReleasesPage";

const score = (passed: number) => ({
  passed,
  tasks: 4,
  accuracy: passed * 25,
  costPerTaskUsd: 1,
  costedTasks: 4,
  graded: 4,
});
const row = (key: string, extra: object) => ({
  key,
  label: key,
  harness: "pi",
  reasoningLevel: "high",
  changed: false,
  ...extra,
});
const view = {
  preview: {
    fingerprint: "f".repeat(64),
    published: { tasks: 4, tasksPublished: false, trialsPublished: false },
    cohorts: {
      published: {
        tasks: 4,
        unsolved: [],
        rows: [
          row("Rerun", { published: score(2), next: score(3), changed: true }),
          row("Fresh", { next: score(4) }),
          row("Partial", { next: { ...score(2), graded: 3, hidden: true } }),
        ],
      },
    },
  },
  head: { id: "11111111-1111-4111-8111-111111111111" },
  current: { releasedAt: "2026-09-02T00:00:00.000Z", releasedBy: "priya" },
  resultsSiteUrl: null,
};

let browser: Window;
let root: Root;
let container: HTMLDivElement;
let restore: () => void;
let sent: unknown[];

beforeEach(async () => {
  sent = [];
  browser = new Window({ url: "https://selfbench.test" });
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    navigator: browser.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (
    _: unknown,
    init?: RequestInit,
  ) => {
    if (!init) return Response.json(view);
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ release: { settings: 1, tasks: 4 } });
  }) as unknown as typeof globalThis.fetch);
  restore = () => {
    fetch.mockRestore();
    uninstall();
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const org = { login: "team", kind: "org" as const, role: "admin" as const };
  await act(async () =>
    root.render(
      <MemoryRouter>
        <Routes>
          <Route element={<Outlet context={{ org, orgs: [org] }} />}>
            <Route
              path="/"
              element={
                <Releases target={{ url: "/releases", label: "team/api", pageUrl: () => "" }} />
              }
            />
          </Route>
        </Routes>
      </MemoryRouter>,
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  restore();
  await browser.happyDOM.close();
});

const box = (label: string) =>
  container.querySelector<HTMLInputElement>(`input[aria-label^="${label}"]`);
const publish = async () => {
  const button = [...container.querySelectorAll("button")].find((b) => b.textContent === "Publish");
  await act(async () => button?.click());
  return sent.at(-1);
};

test("public rows stay as they are and new ones stay off until ticked", async () => {
  expect(box("Public: Rerun")?.checked).toBe(true);
  expect(box("Public: Fresh")?.checked).toBe(false);
  expect(box("Update: Rerun")?.checked).toBe(false);
  expect(container.textContent).toContain("50%75%");
  expect(await publish()).toMatchObject({ settings: ["Rerun"], update: [], tasks: "published" });
});

test("a ticked Update and a ticked new row are what publishing sends", async () => {
  await act(async () => box("Update: Rerun")?.click());
  await act(async () => box("Public: Fresh")?.click());
  expect(container.textContent).toContain("adds 1, updates 1, and removes 0");
  expect(await publish()).toMatchObject({ settings: ["Rerun", "Fresh"], update: ["Rerun"] });
});

test("a selected partial score preserves private figures but is marked hidden publicly", async () => {
  await act(async () => box("Public: Partial")?.click());
  expect(container.textContent).toContain("Hidden from Public Results");
  expect(container.textContent).toContain("3 Graded");
});
