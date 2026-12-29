import { expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { installGlobals } from "../../shared/test-globals";
import { StartReviewBatch } from "./StartReviewBatch";

for (const canManage of [true, false])
  test(`batch key editor respects canManage=${canManage} and returns to the batch`, async () => {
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
      if (String(url).endsWith("/catalog")) return Response.json({ models: [] });
      if (url === "/api/orgs/example/credentials")
        return Response.json(
          init?.method === "POST"
            ? { id: "fixture", kind: "openai", auth: "api-key", name: "test" }
            : { credentials: [], canManage },
        );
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
                  element={
                    <StartReviewBatch
                      busy={false}
                      error=""
                      close={() => {}}
                      start={() => {
                        throw new Error("unexpected start");
                      }}
                    />
                  }
                />
              </Route>
            </Routes>
          </MemoryRouter>,
        ),
      );
      expect(container.querySelector("dialog")?.className).toContain("ml-auto");
      expect(container.querySelector("dialog header")?.textContent).toContain("example/app");
      expect(button("Generate")?.disabled).toBe(true);
      expect(!!button("Add API Key")).toBe(canManage);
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
