import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { installGlobals } from "../../test-globals";
import { DocsPicker, useDocsPicker } from "./DocsPicker";

test("docs picker requires a choice even with a root README, selects folders without duplicates and flags stale selections", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  let files = ["packages/sdk/docs/", "readme.rst", "docs/", "docs/sdk.md"];
  const calls: unknown[] = [];
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    localStorage: browser.localStorage,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)));
      return Response.json({ choices: files });
    },
  });
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  let current!: ReturnType<typeof useDocsPicker>;
  function Probe({ pr }: { pr: string }) {
    current = useDocsPicker("example", "example/sdk", pr);
    return <DocsPicker picker={current} />;
  }
  const show = async (pr: string) => {
    await act(async () => root.render(<Probe pr={pr} />));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, pr ? 450 : 5));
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
    await show("");
    expect(current.paths).toBe("");
    await click("Choose Files");
    expect(node.textContent).not.toContain("Done");
    await act(async () => document.body.click());
    expect(node.querySelector("input")).toBeNull();
    expect(current.paths).toBe("");
    await click("Choose Files");
    await click("readme.rst");
    expect(node.querySelector("input")).toBeNull();
    expect(document.activeElement?.textContent).toBe("Add Files");
    expect(current.paths).toBe("readme.rst");
    expect(calls).toEqual([{ browse: true }]);
    await click("Add Files");
    await click("docs/sdk.md");
    expect(current.paths).toBe("readme.rst,docs/sdk.md");
    await click("Add Files");
    await click("docs/");
    expect(current.paths).toBe("readme.rst,docs");
    files = ["docs/"];
    await show("17");
    expect(current.paths).toBe("");
    expect(node.textContent).toContain("Unavailable: readme.rst");
    await click("Remove readme.rst");
    expect(current.paths).toBe("docs");
  } finally {
    await act(async () => root.unmount());
    uninstall();
    await browser.happyDOM.close();
  }
});
