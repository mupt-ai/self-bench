import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { installGlobals } from "../../shared/test-globals";
import { agentPrompt } from "./agent-prompt";
import { SetupPopup } from "./SetupPopup";

test("setup opens on the prompt to copy, with the manual steps a click away and back", async () => {
  const browser = new Window({ url: "https://app.selfbench.dev" });
  let copied = "";
  Object.defineProperty(browser.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied = text;
      },
    },
  });
  const uninstall = installGlobals({
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <MemoryRouter>
          <SetupPopup
            org="acme"
            setup={{
              credentials: [],
              canManage: true,
              dockerSandbox: false,
              incomplete: true,
              refresh: async () => {},
              dialogOpen: true,
              openDialog: () => {},
              closeDialog: () => {},
            }}
          />
        </MemoryRouter>,
      ),
    );
    const click = async (label: string) => {
      const found = [...container.querySelectorAll("button")].find(
        (each) => each.textContent === label,
      );
      if (!found) throw new Error(`Missing ${label}`);
      await act(async () => found.click());
      return found;
    };
    const button = await click("Copy Prompt");
    expect(copied).toBe(agentPrompt("https://app.selfbench.dev", "acme"));
    expect(button.textContent).toBe("Copied");
    await click("Set Up Manually");
    expect(container.textContent).toContain("Connect Your Models");
    await click("Use Your Agent");
    expect(container.textContent).toContain("Set Up with Your Agent");
  } finally {
    await act(async () => root.unmount());
    uninstall();
    await browser.happyDOM.close();
  }
});
