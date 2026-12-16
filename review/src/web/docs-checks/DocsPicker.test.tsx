import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { installGlobals } from "../../test-globals";
import { DocsPicker, useDocsPicker } from "./DocsPicker";

test("docs picker detects a root README, selects folders without duplicates and flags stale selections", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  const calls: unknown[] = [];
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    localStorage: browser.localStorage,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)));
      return Response.json({ choices: ["docs/README.md", "readme.rst", "docs/", "docs/sdk.md"] });
    },
  });
  const node = document.createElement("div");
  const root = createRoot(node);
  let current!: ReturnType<typeof useDocsPicker>;
  function Probe() {
    current = useDocsPicker("example", "example/sdk", "saved");
    return <DocsPicker picker={current} />;
  }
  const show = async (key: string) => {
    await act(async () => root.render(<Probe key={key} />));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  };
  const click = async (text: string) => {
    const button = [...node.querySelectorAll("button")].find(
      (el) => el.textContent === text || el.getAttribute("aria-label") === text,
    );
    expect(button).toBeDefined();
    await act(async () => button?.click());
  };
  try {
    await show("default");
    expect(current.paths).toBe("readme.rst");
    expect(calls).toEqual([{ browse: true }]);
    await click("Add Files");
    await click("docs/sdk.md");
    expect(current.paths).toBe("readme.rst,docs/sdk.md");
    await click("Add Files");
    await click("docs/");
    expect(current.paths).toBe("readme.rst,docs");
    browser.localStorage.setItem("saved", "docs,removed.md");
    await show("saved");
    expect(current.paths).toBe("");
    expect(node.textContent).toContain("Unavailable: removed.md");
    await click("Remove removed.md");
    expect(current.paths).toBe("docs");
  } finally {
    await act(async () => root.unmount());
    uninstall();
    await browser.happyDOM.close();
  }
});
