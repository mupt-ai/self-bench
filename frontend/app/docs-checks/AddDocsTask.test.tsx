import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { installGlobals } from "../../shared/test-globals";
import { BatchHistoryPage } from "../batches/BatchHistoryPage";
import { BatchPage } from "../batches/BatchPage";
import { DocsChecksPage } from "./DocsChecksPage";
import { DocsScope } from "./DocsLayout";

test("suggesting does not create tasks; leave and reopen a job before generating selected drafts", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  const submitted: number[] = [];
  let id = "";
  const attempts: string[] = [];
  let failed = true;
  let ready = false;
  let reads = 0;
  const datasets = 0;
  const model = { id: "gpt-6.1-sol", label: "GPT", gateways: { openrouter: "openai/gpt-6.1-sol" } };
  const restore = installGlobals({
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    localStorage: browser.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("/repos"))
        return Response.json({
          repos: datasets ? [{ kind: "eval", fullName: "evals/docs-12" }] : [],
        });
      if (url.endsWith("/generation-options"))
        return Response.json({
          available: true,
          managed: { models: true, sandbox: true },
          models: [model],
          credentials: [],
          sandboxes: [],
        });
      if (url.endsWith("/docs-snapshots")) {
        if (body.browse) return Response.json({ choices: ["docs/"] });
        reads++;
        return Response.json({
          repo: "acme/sdk",
          snapshots: [{ archive: "YQ==", name: "With Docs", fileCount: 1200 }],
        });
      }
      if (url.includes("/docs-suggestions")) {
        if (body.id) {
          id = body.id;
          attempts.push(id);
          if (attempts.length === 1)
            await new Promise<void>((resolve) =>
              init?.signal?.addEventListener("abort", () => resolve()),
            );
        }
        if (body.action === "retry") failed = false;
        if (body.pick) submitted.push(...body.pick);
        const job = {
          id,
          paths: "docs",
          fileCount: 1200,
          createdAt: 1,
          status: failed ? "failed" : ready ? "ready" : "reading",
          submitted,
          pending: [],
          count: 3,
          version: 2,
          suggestions: ready
            ? ["Send", "Skip", "Read"].map((title) => ({
                title,
                description: `${title} a message`,
                difficulty: "easy",
              }))
            : [],
        };
        return Response.json(
          url.endsWith("/docs-suggestions") && !body.id ? { jobs: id ? [job] : [] } : job,
        );
      }
      return Response.json({ tasks: [], credentials: [], repo: {}, task: {} });
    },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = async (name: string) => {
    const el = [...container.querySelectorAll<HTMLElement>("a,button,input[type=checkbox]")].find(
      (item) => item.getAttribute("aria-label") === name || item.textContent?.trim().endsWith(name),
    );
    if (!el) throw new Error(`Missing ${name}: ${container.textContent}`);
    await act(async () => el.click());
  };
  try {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/docs-checks/acme/sdk?q=guide"]}>
          <Routes>
            <Route element={<Outlet context={{ org: { login: "acme" }, orgs: [] }} />}>
              <Route
                path="docs-checks/:owner/:name"
                element={<DocsScope org="acme" dataset="evals/docs-12" />}
              >
                <Route index element={<DocsChecksPage />} />
                <Route path="batches" element={<BatchHistoryPage />} />
                <Route path="batches/:batchId" element={<BatchPage />} />
              </Route>
            </Route>
          </Routes>
        </MemoryRouter>,
      ),
    );
    const wait = async () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    const start = async () => {
      await click("Generate Batch");
      await wait();
      await act(async () =>
        container
          .querySelector<HTMLElement>('[role="treeitem"][title="docs"] [data-checkbox]')
          ?.click(),
      );
      await click("Generate");
      await wait();
    };
    const currentTab = () =>
      container.querySelector('nav[aria-label="Repository Sections"] a[aria-current="page"]')
        ?.textContent;
    await wait();
    expect(currentTab()).toBe("Dataset");
    // The first start never answers; leaving the page abandons the request, not its identity.
    await start();
    const history = container.querySelector('a[href$="/batches?q=guide"][aria-label="History"]');
    expect(history?.textContent).toBe("");
    expect(history?.querySelector("svg")).toBeTruthy();
    await click("History");
    expect(currentTab()).toBe("Dataset");
    expect(container.querySelector("h1")?.textContent).toBe("History");
    await click("Back to Dataset");
    await start();
    expect(attempts).toEqual([id, id]);
    expect(id).not.toBe("");
    // Starting opens the batch's own page, where discovery is retried and its tasks are chosen.
    expect(currentTab()).toBe("Dataset");
    await click("Retry Discovery");
    await wait();
    expect(datasets).toBe(0);
    expect(submitted).toEqual([]);
    expect(container.textContent).toContain("Reading Docs");
    expect(container.querySelector('a[href$="/batches?q=guide"]')?.textContent).toBe(
      "Back to History",
    );
    await click("Back to History");
    expect(container.textContent).toContain("Discovering");
    ready = true;
    await click("Reading Docs");
    await wait();
    await click("Send");
    await click("Read");
    await click("Generate 2 Tasks");
    expect(submitted).toEqual([1, 3]);
    expect(reads).toBe(0);
  } finally {
    await act(async () => root.unmount());
    restore();
    await browser.happyDOM.close();
  }
});
