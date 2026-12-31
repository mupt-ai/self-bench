import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { installGlobals } from "../../shared/test-globals";
import { DocsPicker, useDocsPicker } from "./DocsPicker";

test("docs picker browses the repository as a tree, checks files and folders, searches and flags stale selections", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  let files = [
    "packages/sdk/docs/",
    "packages/sdk/docs/api.md",
    "packages/sdk/docs/setup.md",
    "packages/sdk/notes.md",
    "readme.rst",
    "docs/",
    "docs/sdk.md",
  ];
  const calls: unknown[] = [];
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    localStorage: browser.localStorage,
    HTMLElement: browser.HTMLElement,
    HTMLInputElement: browser.HTMLInputElement,
    KeyboardEvent: browser.KeyboardEvent,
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
  const rows = () =>
    [...node.querySelectorAll('[role="treeitem"]')].map(
      (row) => `${row.getAttribute("title")}:${row.getAttribute("aria-checked")}`,
    );
  const row = (path: string) => {
    const found = node.querySelector(`[role="treeitem"][title="${path}"]`) as HTMLElement | null;
    expect(found).not.toBeNull();
    return found as HTMLElement;
  };
  const open = (path: string) => act(async () => row(path).click());
  const check = (path: string) =>
    act(async () => (row(path).querySelector("[data-checkbox]") as HTMLElement).click());
  const button = (text: string) =>
    act(async () =>
      [...node.querySelectorAll("button")].find((el) => el.textContent === text)?.click(),
    );
  // React watches the focused input for changes on keyup here: see ApiKeysPage.test.tsx.
  const type = async (value: string) => {
    const search = node.querySelector("input") as HTMLInputElement;
    Object.assign(search, { attachEvent() {}, detachEvent() {} });
    const event = (name: string) => new browser.Event(name, { bubbles: true }) as unknown as Event;
    await act(async () => search.dispatchEvent(event("focusin")));
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(search), "value")?.set?.call(
        search,
        value,
      );
      search.dispatchEvent(event("keyup"));
    });
  };
  try {
    await show("");
    expect(calls).toEqual([{ browse: true }]);
    // Folders come first, closed, with nothing selected.
    expect(rows()).toEqual(["docs:false", "packages:false", "readme.rst:false"]);
    expect(current.paths).toBe("");

    // Clicking a file checks it; clicking a folder opens it without checking it.
    await open("readme.rst");
    expect(current.paths).toBe("readme.rst");
    await open("docs");
    expect(rows()).toContain("docs/sdk.md:false");
    expect(row("docs").getAttribute("aria-expanded")).toBe("true");

    // Checking every file of a folder the server offers whole selects the folder.
    await check("docs/sdk.md");
    expect(current.paths).toBe("docs,readme.rst");
    await check("docs");
    expect(current.paths).toBe("readme.rst");

    // A folder too large to share whole selects what is under it, and unchecking one file
    // inside a selected folder keeps its siblings.
    await check("packages");
    expect(current.paths).toBe("packages/sdk/docs,packages/sdk/notes.md,readme.rst");
    await open("packages");
    await open("packages/sdk");
    expect(row("packages").getAttribute("aria-checked")).toBe("true");
    await open("packages/sdk/docs");
    await check("packages/sdk/docs/api.md");
    expect(current.paths).toBe("packages/sdk/docs/setup.md,packages/sdk/notes.md,readme.rst");
    expect(row("packages").getAttribute("aria-checked")).toBe("mixed");

    // The arrow keys move between rows and Space toggles the focused one.
    for (const code of ["ArrowDown", "ArrowDown", "Space"])
      await act(async () => {
        row("packages").dispatchEvent(new KeyboardEvent("keydown", { code, bubbles: true }));
        document.dispatchEvent(new KeyboardEvent("keyup", { code, bubbles: true }));
      });
    expect(current.paths).toBe("packages/sdk/docs/setup.md,readme.rst");

    await button("Clear Selection");
    expect(current.paths).toBe("");

    // Search keeps the tree, opening the folders that lead to each match.
    await type("setup");
    expect(rows()).toEqual([
      "packages:false",
      "packages/sdk:false",
      "packages/sdk/docs:false",
      "packages/sdk/docs/setup.md:false",
    ]);
    // The picker sits in the Generate Batch form, which Enter in a search would otherwise submit.
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => node.querySelector("input")?.dispatchEvent(enter));
    expect(enter.defaultPrevented).toBe(true);
    await type("sdk");
    await button("Select All Matches");
    expect(current.paths).toBe("docs,packages/sdk/docs,packages/sdk/notes.md");

    // In the PR, docs/ is no longer offered whole: removing what is gone keeps its files.
    files = ["docs/sdk.md", "docs/guide.md"];
    await show("17");
    expect(current.paths).toBe("");
    expect(node.textContent).toContain(
      "Not in this version of the repository: docs, packages/sdk/docs, packages/sdk/notes.md.",
    );
    await button("Remove Unavailable");
    expect(current.paths).toBe("docs/guide.md,docs/sdk.md");
  } finally {
    await act(async () => root.unmount());
    uninstall();
    await browser.happyDOM.close();
  }
});
