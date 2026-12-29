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
        '[aria-label="Add a shared model API key or connect a Codex subscription to generate tasks."]',
      ),
    ).not.toBeNull();
  } finally {
    await mounted.cleanup();
  }
});

test("generation runs on a Codex subscription and labels it clearly", async () => {
  const codexId = "00000000-0000-4000-8000-000000000006";
  const mounted = await mountGenerateBatch([
    {
      id: codexId,
      name: "Work Codex",
      kind: "dari-link",
      auth: "codex-login",
      subscription: "openai_codex",
      linkModels: {
        models: [
          { id: "openai/gpt-6.2-sol", only: "codex" },
          { id: "openai/gpt-6.3-astra", only: "codex" },
        ],
        prefixes: [],
      },
    },
    modalSandbox,
  ]);
  try {
    const { container, button } = mounted;
    const select = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Model Credential"]',
    );
    expect(select?.value).toBe(codexId);
    expect(select?.textContent).toContain("Codex · Work Codex");
    expect(button("Generate").disabled).toBe(false);
    await act(async () => button("Author Model").click());
    const offered = [...container.querySelectorAll('[role="option"]')].map((item) =>
      item.textContent?.trim(),
    );
    expect(offered).toEqual(expect.arrayContaining(["GPT-6.2 Sol", "GPT-6.3 Astra"]));
    expect(offered).not.toContain("Claude Opus 5.5");
  } finally {
    await mounted.cleanup();
  }
});

test("incompatible Codex subscription and Claude model selection shows an alert and blocks submission", async () => {
  const codexId = "00000000-0000-4000-8000-000000000006";
  const anthropicId = "00000000-0000-4000-8000-000000000007";
  const mounted = await mountGenerateBatch([
    {
      id: codexId,
      name: "Work Codex",
      kind: "dari-link",
      auth: "codex-login",
      subscription: "openai_codex",
      linkModels: { models: [{ id: "openai/gpt-6.2-sol", only: "codex" }], prefixes: [] },
    },
    { id: anthropicId, name: "Anthropic", kind: "anthropic", auth: "api-key" },
    modalSandbox,
  ]);
  try {
    const { container, button } = mounted;
    const select = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Model Credential"]',
    );
    if (!select) throw new Error("Missing Model Credential select");
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")?.set?.call(
        select,
        codexId,
      );
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(select.value).toBe(codexId);
    await act(async () => button("Verifier Model").click());
    const claudeOption = [...container.querySelectorAll('[role="option"]')].find(
      (item) => item.textContent?.trim() === "Claude Sonnet 5.5",
    ) as HTMLElement | undefined;
    if (!claudeOption) throw new Error("Missing Claude Sonnet 5.5 option");
    await act(async () => claudeOption.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "The selected Codex subscription cannot run the chosen author or verifier model.",
    );
    expect(button("Generate").disabled).toBe(true);
  } finally {
    await mounted.cleanup();
  }
});
