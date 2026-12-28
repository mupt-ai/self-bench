import { expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { VALIDATIONBENCH_PROTOCOL } from "../../../src/code-review/scoring";
import { installGlobals } from "../../shared/test-globals";
import { CodeReviewPages } from "./CodeReviewLayout";
import { CodeReviewDatasetPage } from "./DatasetPage";

const path = "/code-review/example/app";
const api = "/api/orgs/example/repos/example/app/code-review";
const proposed = [
  { id: "first", pullNumber: 42 },
  { id: "second", pullNumber: 43 },
].map((entry) => ({
  ...entry,
  protocol: VALIDATIONBENCH_PROTOCOL,
  headSha: "b".repeat(40),
  baseSha: "a".repeat(40),
  source: "incident",
  provenance: [],
  bugs: [{ path: "pages.ts", line: 4, id: "bug", severity: "P1", impact: "Checkout fails." }],
}));

test("Dataset requires a decision on every proposal and offers Run after saving exact choices", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    Event: browser.Event,
    CustomEvent: browser.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const sent: unknown[] = [];
  const approved = [{ ...proposed[0], state: "accepted", revision: "initial" }];
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    if (input === api) return Response.json({ cases: sent.length ? approved : [], runs: [] });
    if (input === `${api}/dataset/decide` && init?.method === "POST") {
      sent.push(JSON.parse(String(init.body)));
      return Response.json({ id: "batch" });
    }
    if (input === `${api}/dataset`)
      return Response.json(
        sent.length
          ? {
              status: "COMPLETED",
              id: "batch",
              outcome: "published",
              summary: {
                scanned: 2,
                candidates: 2,
                rejected: [],
                failed: [],
                published: 1,
                declined: 1,
                refused: 0,
              },
            }
          : { status: "AWAITING_APPROVAL", id: "batch", cases: proposed },
      );
    throw new Error(`Unexpected request: ${input}`);
  }) as typeof globalThis.fetch);
  try {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route element={<Outlet context={{ org: { login: "example" }, orgs: [] }} />}>
              <Route
                path="code-review/:owner/:name"
                element={<CodeReviewPages org="example" repo="example/app" />}
              >
                <Route index element={<CodeReviewDatasetPage />} />
              </Route>
            </Route>
          </Routes>
        </MemoryRouter>,
      ),
    );
    const save = () => {
      const found = [...container.querySelectorAll("button")].find((b) =>
        b.textContent?.startsWith("Save Decisions"),
      );
      if (!found) throw new Error("Expected batch decisions on Dataset");
      return found;
    };
    const decide = (pull: number, value: string) =>
      act(async () => {
        const select = container.querySelector<HTMLSelectElement>(
          `select[aria-label^="Decision for PR #${pull} "]`,
        );
        if (!select) throw new Error(`Expected a decision field for PR #${pull}`);
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
    expect(save().disabled).toBe(true);
    await decide(42, "accept");
    expect(save().disabled).toBe(true);
    expect(sent).toHaveLength(0);
    await decide(43, "reject");
    await act(async () => save().click());
    expect(sent).toEqual([{ id: "batch", accept: ["first"], reject: ["second"] }]);
    expect(container.textContent).toContain("1 approved task added to your dataset.");
    const link = [...container.querySelectorAll("a")].find((a) => a.textContent === "Open Run");
    expect(link?.getAttribute("href")).toBe(`${path}/run`);
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
    uninstall();
    await browser.happyDOM.close();
  }
});
