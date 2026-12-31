import { expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { installGlobals } from "../../shared/test-globals";
import { GenerateReviewBatch } from "./GenerateReviewBatch";

for (const mode of ["admin", "member", "plan", "mixed"])
  test(`verification credentials for ${mode}`, async () => {
    const canManage = mode === "admin";
    const withPlan = mode === "plan" || mode === "mixed";
    const models = ["openai", "anthropic", "google"].map((vendor) => ({
      id: `${vendor}/fixture`,
      label: vendor,
      model: `${vendor}/fixture`,
      provider: vendor === "openai" ? "openai" : "openrouter",
      harnesses: ["pi"],
      source: "fixture",
    }));
    const privateAccounts = withPlan
      ? [
          {
            id: "codex",
            name: "Plan",
            kind: "dari-link",
            auth: "codex-login",
            subscription: "openai_codex",
            linkModels: { models: [{ id: "openai/fixture", only: "codex" }], prefixes: [] },
          },
          {
            id: "claude",
            name: "Other",
            kind: "dari-link",
            auth: "claude-login",
            subscription: "anthropic_claude_code",
            linkModels: {
              models: [{ id: "anthropic/fixture", only: "claude-code" }],
              prefixes: [],
            },
          },
        ]
      : [];
    const credentials =
      mode === "mixed"
        ? [{ id: "gateway", kind: "openrouter", auth: "api-key", name: "Gateway" }]
        : [];
    let submitted: unknown;
    const browser = new Window({ url: "https://selfbench.test" });
    const uninstall = installGlobals({
      window: browser,
      document: browser.document,
      HTMLElement: browser.HTMLElement,
      Event: browser.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const fetch = spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
      if (String(url).endsWith("/catalog"))
        return Response.json({ models: withPlan ? models : [] });
      if (url === "/api/orgs/example/credentials")
        return Response.json(
          init?.method === "POST"
            ? { id: "fixture", kind: "openai", auth: "api-key", name: "test" }
            : { credentials, privateAccounts, canManage },
        );
      if (url === "/api/review/batches" && init?.method === "POST") {
        submitted = JSON.parse(String(init.body));
        return Response.json({ id: "batch" }, { status: 202 });
      }
      throw new Error("Unexpected request");
    }) as typeof globalThis.fetch);
    const button = (text: string) =>
      Array.from(container.querySelectorAll("button")).find((b) => b.textContent === text);
    try {
      await act(async () =>
        root.render(
          <MemoryRouter initialEntries={["/code-review/example/app"]}>
            <Routes>
              <Route element={<Outlet context={{ org: { login: "example" } }} />}>
                <Route
                  path="code-review/:owner/:name"
                  element={<GenerateReviewBatch base="/api/review" onStarted={() => {}} />}
                />
              </Route>
            </Routes>
          </MemoryRouter>,
        ),
      );
      await act(async () => button("Generate Batch")?.click());
      expect(container.querySelector("dialog")?.className).toContain("ml-auto");
      expect(container.querySelector("dialog header")?.textContent).toContain("example/app");
      expect(button("Generate")?.disabled).toBe(true);
      expect(!!button("Add API Key")).toBe(canManage);
      if (withPlan) {
        for (const trigger of container.querySelectorAll<HTMLButtonElement>(
          '[aria-haspopup="listbox"]',
        )) {
          await act(async () => trigger.click());
          await act(async () =>
            container.querySelector<HTMLButtonElement>('[role="option"]')?.click(),
          );
          if (mode === "plan") break;
        }
        expect(container.textContent).toContain("Plan · Codex Subscription");
        if (mode === "plan") {
          expect(container.textContent).toContain("1 of 3");
          expect(container.textContent).toContain("Claude Code subscriptions cannot");
          expect(button("Generate")?.disabled).toBe(true);
        } else {
          const credential = container.querySelector<HTMLSelectElement>(
            '[aria-label="Reviewer 1 Credential"]',
          );
          if (!credential) throw Error("Missing selection");
          expect(credential.value).toBe("");
          await act(async () => {
            credential.value = "codex";
            credential.dispatchEvent(new Event("change", { bubbles: true }));
          });
          expect(button("Generate")?.disabled).toBe(false);
          await act(async () => button("Generate")?.click());
          expect(submitted).toMatchObject({
            reviewers: models.map(({ id }) => ({
              model: id,
              credentialId: id.startsWith("openai") ? "codex" : "gateway",
            })),
          });
        }
        return;
      }
      if (!canManage) {
        expect(container.textContent).toContain("workspace admin");
        return;
      }
      await act(async () => button("Add API Key")?.click());
      expect(container.textContent).toContain("Shared with example");
      await act(async () => button("Cancel")?.click());
      expect(container.textContent).toContain("Generate Batch");
      await act(async () => button("Add API Key")?.click());
      await act(async () => {
        container
          .querySelector("form")
          ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(container.textContent).toContain("Reviewer 1 Model");
      expect(container.querySelector("input")?.value).toBe("10");
    } finally {
      await act(async () => root.unmount());
      fetch.mockRestore();
      uninstall();
      browser.close();
    }
  });
