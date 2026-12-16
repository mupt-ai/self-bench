import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { installGlobals } from "../../test-globals";
import { DocsChecksPage } from "./DocsChecksPage";
import { DocsScope } from "./DocsLayout";

test("suggesting does not create tasks; a partial submission keeps only unsubmitted drafts for retry", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  const submitted: string[] = [];
  let reads = 0;
  let datasets = 0;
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
          snapshots: [{ archive: "YQ==", name: "With Docs", excerpt: "Guide" }],
        });
      }
      if (url.endsWith("/docs-suggestions"))
        return Response.json({
          suggestions: ["Send", "Skip", "Read"].map((title) => ({
            title,
            description: `${title} a message`,
            difficulty: "easy",
          })),
        });
      if (url.endsWith("/evals")) datasets++;
      if (url.endsWith("/tasks/from-scenario")) {
        submitted.push(body.title);
        if (submitted.length === 2) return Response.json({ error: "Task limit" }, { status: 409 });
      }
      return Response.json({ tasks: [], credentials: [], repo: {}, task: {} });
    },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = async (name: string) => {
    const el = [...container.querySelectorAll<HTMLElement>("button,input[type=checkbox]")].find(
      (item) => item.getAttribute("aria-label") === name || item.textContent?.trim() === name,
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
    await click("Send");
    await click("Read");
    await click("Generate 2 Tasks");
    expect(container.textContent).toContain("1 already submitted. Task limit");
    expect(container.querySelector('[aria-label="Send"]')).toBeNull();
    await click("Generate 1 Task");
    expect(submitted).toEqual(["Send", "Read", "Read"]);
    expect(reads).toBe(1);
    expect(datasets).toBe(1);
  } finally {
    await act(async () => root.unmount());
    restore();
    await browser.happyDOM.close();
  }
});
