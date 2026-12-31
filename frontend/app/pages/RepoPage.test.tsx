import { expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";
import { installGlobals } from "../../shared/test-globals";
import { BatchHistoryPage } from "../batches/BatchHistoryPage";
import { BatchPage } from "../batches/BatchPage";
import { BatchProvider } from "../batches/BatchProvider";
import { generationBatches } from "../batches/generation-source";
import type { OrgContext } from "../shell/SiteLayout";
import { RepoPage } from "./RepoPage";

test("Dataset keeps its filters through batch history and details, and only shows live progress", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const org = { login: "team", kind: "org", role: "member" } as const;
  const fullName = "team/repo";
  const dataset = `/repos/${fullName}`;
  const search = "?state=all&q=parser";
  const api = `/api/orgs/${org.login}/repos`;
  const batchApi = `${api}/${fullName}/batches`;
  const runs = [{ runId: "batch-build", attachedAt: "2026-12-25T12:30:00Z", attachedBy: "team" }];
  let phase = "authoring";
  let error = false;
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    if (init?.method && init.method !== "GET") throw new Error("Unexpected mutation");
    switch (String(input)) {
      case api:
        return Response.json({ error: "Branch metadata unavailable" }, { status: 503 });
      case `${api}/${fullName}/tasks`:
        return Response.json({ tasks: [] });
      case batchApi:
        return Response.json({ batches: runs });
      case `${batchApi}/batch-build`:
        return error
          ? Response.json({ error: "Status temporarily unavailable" }, { status: 503 })
          : Response.json({ runId: "batch-build", phase, discovered: 3, accepted: 1 });
      default:
        throw new Error(`Unexpected request: ${input}`);
    }
  }) as typeof globalThis.fetch);
  const router = createMemoryRouter(
    [
      {
        path: "repos/:owner/:name",
        element: (
          <BatchProvider source={generationBatches({ org: org.login, fullName })}>
            <Outlet context={{ org, orgs: [org] } satisfies OrgContext} />
          </BatchProvider>
        ),
        children: [
          { index: true, element: <RepoPage /> },
          { path: "batches", element: <BatchHistoryPage /> },
          { path: "batches/:batchId", element: <BatchPage /> },
        ],
      },
    ],
    { initialEntries: [dataset + search] },
  );
  const link = (text: string) => {
    const anchor = [...container.querySelectorAll("a")].find((node) =>
      node.textContent?.trim().startsWith(text),
    );
    if (!anchor) throw new Error(`Missing link: ${text}`);
    return anchor;
  };
  const active = () => container.querySelector('[aria-label="Active Batches"]');
  const refresh = () => act(async () => browser.dispatchEvent(new browser.Event("focus")));
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(container.querySelector('section[aria-label="Dataset"]')).not.toBeNull();
    expect(active()?.textContent).toContain("3 Discovered · 1 Verified");
    const generate = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
    expect(generate?.textContent).toContain("Generate Batch");
    expect(generate?.disabled).toBe(false);
    expect(link("View Progress").getAttribute("href")).toBe(
      `${dataset}/batches/batch-build${search}`,
    );
    await act(async () => link("View Progress").click());
    expect(container.textContent).toContain("Generating Tasks");
    await act(async () => link("Back to History").click());
    expect(container.querySelector("h1")?.textContent).toBe("History");
    expect(link("Batch build").getAttribute("href")).toBe(
      `${dataset}/batches/batch-build${search}`,
    );
    await act(async () => link("Back to Dataset").click());
    expect(router.state.location.search).toBe(search);

    error = true;
    await refresh();
    expect(active()?.textContent).toContain("Status Unavailable");
    expect(active()?.textContent).not.toContain("Discovered");

    error = false;
    phase = "complete";
    await refresh();
    expect(active()).toBeNull();
    const history = container.querySelector<HTMLAnchorElement>('a[aria-label="History"]');
    expect(history?.textContent).toBe("");
    expect(history?.querySelector("svg")).toBeTruthy();
    await act(async () => history?.click());
    expect(link("Batch build").textContent).toContain("Complete");
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
    uninstall();
    await browser.happyDOM.close();
  }
});
