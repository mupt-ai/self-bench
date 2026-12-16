import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { installGlobals } from "../../test-globals";
import { DocsChecksPage } from "./DocsChecksPage";
import { DocsScope } from "./DocsLayout";
import { ReviewSuggestions } from "./Suggestions";

test("suggesting does not create tasks; leave and reopen a job before generating selected drafts", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  const submitted: number[] = [];
  let id = "";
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
        if (body.id) id = body.id;
        if (body.pick) submitted.push(...body.pick);
        const job = {
          id,
          paths: "docs",
          fileCount: 1200,
          createdAt: 1,
          status: ready ? "ready" : "reading",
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
        return Response.json(url.endsWith("/docs-suggestions") && !body.id ? { jobs: [job] } : job);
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
        <MemoryRouter initialEntries={["/docs-checks/acme/sdk/add-task"]}>
          <Routes>
            <Route element={<Outlet context={{ org: { login: "acme" }, orgs: [] }} />}>
              <Route
                path="docs-checks/:owner/:name"
                element={<DocsScope org="acme" dataset="evals/docs-12" />}
              >
                <Route path="suggestions/:jobId" element={<ReviewSuggestions />} />
                <Route index element={<DocsChecksPage />} />
                <Route path="add-task" element={<DocsChecksPage adding />} />
              </Route>
            </Route>
          </Routes>
        </MemoryRouter>,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    await click("Choose Files");
    await click("docs/");
    await click("Suggest Tasks");
    expect(datasets).toBe(0);
    expect(submitted).toEqual([]);
    expect(container.textContent).toContain("Reading docs");
    await click("Back to Dataset");
    expect(container.textContent).toContain("Reading Docs");
    ready = true;
    await click("Reading Docs");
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
