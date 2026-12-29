import { expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { catalog } from "../../../src/gateway/catalog";
import { installGlobals } from "../../shared/test-globals";
import { GenerateBatch } from "./GenerateBatch";

// Generation on a stored credential: the models it can run are offered, and a workspace with no
// credential generation can run says what to connect.

/** Mounts Generate Batch with the given stored credentials, and returns what it renders into. */
async function mountGenerateBatch(credentials: unknown[]) {
  const browser = new Window({ url: "https://selfbench.test" });
  const globals = {
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    Event: browser.Event,
    CustomEvent: browser.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const uninstall = installGlobals(globals);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input) => {
    if (String(input).endsWith("/generation-options"))
      return Response.json({
        models: catalog,
        sandboxes: ["modal"],
        available: true,
        managed: { models: false, sandbox: false },
        credentials,
      });
    throw new Error(`Unexpected request: ${input}`);
  }) as typeof globalThis.fetch);
  const button = (label: string) => {
    const found = [...container.querySelectorAll("button")].find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent?.trim()) === label,
    );
    if (!found) throw new Error(`Missing button: ${label}`);
    return found;
  };
  await act(async () => {
    root.render(
      <MemoryRouter>
        <GenerateBatch repoId={{ org: "team", fullName: "owner/repo" }} />
      </MemoryRouter>,
    );
  });
  await act(async () => button("Generate Batch").click());
  return {
    container,
    button,
    async cleanup() {
      await act(async () => root.unmount());
      fetch.mockRestore();
      uninstall();
      await browser.happyDOM.close();
    },
  };
}

const modalSandbox = {
  id: "00000000-0000-4000-8000-000000000004",
  name: "Modal",
  kind: "modal",
  auth: "api-key",
};
const openaiId = "00000000-0000-4000-8000-000000000003";

test("generation runs on an OpenAI key, and offers only the models it can run", async () => {
  const mounted = await mountGenerateBatch([
    { id: openaiId, name: "OpenAI", kind: "openai", auth: "api-key" },
    modalSandbox,
  ]);
  try {
    const { container, button } = mounted;
    expect(
      container.querySelector<HTMLSelectElement>('select[aria-label="Model Credential"]')?.value,
    ).toBe(openaiId);
    expect(button("Generate").disabled).toBe(false);
    await act(async () => button("Author Model").click());
    const offered = [...container.querySelectorAll('[role="option"]')].map((item) =>
      item.textContent?.trim(),
    );
    expect(offered).toEqual(expect.arrayContaining(["GPT-6.1 Sol", "GPT-6 Astra"]));
    expect(offered).not.toContain("Claude Opus 5.5");
  } finally {
    await mounted.cleanup();
  }
});

test("a workspace whose only model credential is a retired connection asks for a model, with the reason in a tooltip", async () => {
  const mounted = await mountGenerateBatch([
    {
      id: "00000000-0000-4000-8000-000000000005",
      name: "Dari · a@example.com",
      kind: "dari-link",
      auth: "dari-link",
    },
    modalSandbox,
  ]);
  try {
    const { container, button } = mounted;
    expect(container.textContent).toContain("Connect a model to generate tasks.");
    expect(button("Generate").disabled).toBe(true);
    expect(
      container.querySelector(
        '[aria-label="Add a shared model API key to generate tasks. Private subscriptions are for evaluations only."]',
      ),
    ).not.toBeNull();
  } finally {
    await mounted.cleanup();
  }
});
