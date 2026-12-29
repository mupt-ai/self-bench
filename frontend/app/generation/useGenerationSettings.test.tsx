import { expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { catalog } from "../../../src/gateway/catalog";
import { installGlobals } from "../../shared/test-globals";
import { useGenerationSettings } from "./useGenerationSettings";

test("generation defaults select compatible credentials and remember choices within each repository", async () => {
  const browser = new Window({ url: "https://selfbench.test" });
  const globals = {
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const uninstall = installGlobals(globals);
  const root = createRoot(document.createElement("div"));
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  let empty = false;
  let hasFlagship = true;
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (
    _input: Parameters<typeof globalThis.fetch>[0],
  ) =>
    Response.json({
      models: hasFlagship ? catalog : catalog.filter(({ id }) => id !== "openai/gpt-6.3-astra"),
      sandboxes: ["modal", "e2b"],
      available: true,
      managed: { models: false, sandbox: false },
      credentials: empty
        ? []
        : [
            { id: id(1), kind: "openai", auth: "codex-login", name: "Codex" },
            { id: id(2), kind: "anthropic", auth: "api-key", name: "Anthropic" },
            { id: id(3), kind: "openai", auth: "api-key", name: "OpenAI" },
            { id: id(4), kind: "modal", auth: "api-key", name: "Modal" },
            { id: id(5), kind: "openai", auth: "api-key", name: "Other OpenAI" },
            { id: id(6), kind: "e2b", auth: "api-key", name: "E2B" },
          ],
    })) as typeof globalThis.fetch);
  let current!: ReturnType<typeof useGenerationSettings>;
  function Probe({ org, repo, enabled }: { org: string; repo: string; enabled: boolean }) {
    current = useGenerationSettings(org, repo, enabled);
    return null;
  }
  const render = (org = "team", repo = "owner/repo", enabled = true) =>
    act(async () => {
      root.render(<Probe org={org} repo={repo} enabled={enabled} />);
    });
  try {
    await render();
    expect(current.valid).toBe(true);
    expect(current.settings).toEqual({
      authorModel: "openai/gpt-6.3-astra",
      verifierModel: "openai/gpt-6.3-astra",
      reasoning: "high",
      modelAccess: "credential",
      sandbox: "modal",
      modelCredentialId: id(3),
      sandboxCredentialId: id(4),
      harborEnvironment: "modal",
      harborCredentialId: id(4),
    });
    await act(async () => current.setSettings(current.settings, "verifierModel"));
    hasFlagship = false;
    await act(async () => browser.dispatchEvent(new browser.Event("focus")));
    // A pinned model isn't silently changed, and no stale choice can be submitted.
    expect(current.settings.verifierModel).toBe("openai/gpt-6.3-astra");
    expect(current.valid).toBe(false);
    hasFlagship = true;
    await act(async () => browser.dispatchEvent(new browser.Event("focus")));
    expect(current.valid).toBe(true);
    await act(async () =>
      current.setSettings({
        ...current.settings,
        sandbox: "e2b",
        sandboxImage: "selfbench-test",
        harborEnvironment: "modal",
      }),
    );
    expect(current.settings.sandboxCredentialId).toBe(id(6));
    expect(current.settings.harborCredentialId).toBe(id(6));
    expect(current.valid).toBe(true);
    await act(async () =>
      current.setSettings({
        ...current.settings,
        harborEnvironment: "modal",
        harborCredentialId: undefined,
      }),
    );
    expect(current.settings.harborCredentialId).toBe(id(4));
    expect(current.valid).toBe(true);
    await act(async () =>
      current.setSettings({
        ...current.settings,
        harborEnvironment: "e2b",
        harborCredentialId: undefined,
      }),
    );
    expect(current.settings.harborCredentialId).toBe(id(6));
    expect(current.valid).toBe(true);
    await act(async () =>
      current.setSettings({
        ...current.settings,
        harborEnvironment: "daytona",
        harborCredentialId: undefined,
      }),
    );
    expect(current.settings.harborCredentialId).toBeUndefined();
    expect(current.valid).toBe(false);
    await act(async () => current.setSettings({ ...current.settings, sandbox: "modal" }));
    expect(current.settings.sandboxCredentialId).toBe(id(4));
    expect(current.settings.harborEnvironment).toBe("modal");
    expect(current.settings.harborCredentialId).toBe(id(4));
    // Choosing models the selected credential cannot run moves to one that can.
    const openAi = current.settings;
    await act(async () =>
      current.setSettings({
        ...openAi,
        authorModel: "claude-opus-5-5",
        verifierModel: "claude-opus-5-5",
      }),
    );
    expect(current.settings.modelCredentialId).toBe(id(2));
    await act(async () => current.setSettings(openAi));
    expect(current.settings.modelCredentialId).toBe(id(3));
    const chosen: typeof current.settings = {
      ...current.settings,
      authorModel: "gpt-6-astra",
      verifierModel: "gpt-6-sol",
      reasoning: "low" as const,
      modelAccess: "credential" as const,
      sandbox: "modal" as const,
      modelCredentialId: id(5),
      sandboxCredentialId: id(4),
    };
    await act(async () => current.setSettings(chosen));
    await act(async () => root.render(null));
    await render();
    expect(current.settings).toEqual(chosen);
    expect(current.valid).toBe(true);
    await render("other-team");
    expect(current.settings.authorModel).toBe("openai/gpt-6.3-astra");
    expect(current.settings.modelCredentialId).toBe(id(3));
    await render("team", "owner/other");
    expect(current.settings.authorModel).toBe("openai/gpt-6.3-astra");
    await render();
    expect(current.settings).toEqual(chosen);
    // Reopening reads choices saved by the other generation dialog.
    await render("team", "owner/repo", false);
    browser.localStorage.setItem(
      "selfbench-generation:team:owner/repo:v2",
      JSON.stringify({ ...chosen, reasoning: "medium" }),
    );
    await render();
    expect(current.settings.reasoning).toBe("medium");
    // Legacy E2B template overrides must not survive reopening the hosted UI.
    browser.localStorage.setItem(
      "selfbench-generation:legacy:owner/repo",
      JSON.stringify({
        ...chosen,
        sandbox: "e2b",
        sandboxImage: "test",
        sandboxCredentialId: id(6),
        harborEnvironment: "e2b",
        harborCredentialId: id(6),
      }),
    );
    await render("legacy");
    expect(current.settings.sandboxImage).toBeUndefined();
    expect(current.settings.sandboxCredentialId).toBe(id(6));
    expect(current.valid).toBe(true);
    expect(
      JSON.parse(browser.localStorage.getItem("selfbench-generation:legacy:owner/repo:v2") ?? "{}")
        .sandboxImage,
    ).toBeUndefined();
    // An old stored default is indistinguishable from an explicit pick. Preserve it until
    // reviewed, then upgrade only the legacy role or keep both as explicit choices.
    for (const org of ["upgrade", "keep"]) {
      browser.localStorage.setItem(
        `selfbench-generation:${org}:owner/repo`,
        JSON.stringify({ ...chosen, authorModel: "gpt-6.1-sol" }),
      );
      await render(org);
      expect(current.reviewSavedModels).toBe(true);
      expect(current.settings.authorModel).toBe("gpt-6.1-sol");
      await act(async () => current.confirmSavedModels(org === "upgrade"));
      await render("team");
      await render(org);
      expect(current.reviewSavedModels).toBe(false);
      expect(current.settings.authorModel).toBe(
        org === "upgrade" ? "openai/gpt-6.3-astra" : "gpt-6.1-sol",
      );
      expect(current.settings.verifierModel).toBe(chosen.verifierModel);
      expect(current.settings.modelCredentialId).toBe(chosen.modelCredentialId);
    }
    await render();
    empty = true;
    await act(async () => browser.dispatchEvent(new browser.Event("focus")));
    expect(current.valid).toBe(false);
    expect(current.settings.modelCredentialId).toBe(id(5));
    await render("empty-team");
    expect(current.valid).toBe(false);
    expect(current.settings.modelCredentialId ?? "").toBe("");
    empty = false;
    browser.localStorage.setItem("selfbench-generation:corrupt:owner/repo", "{invalid");
    await render("corrupt");
    expect(current.valid).toBe(true);
    expect(current.settings.modelCredentialId).toBe(id(3));
  } finally {
    await act(async () => root.unmount());
    fetch.mockRestore();
    uninstall();
    await browser.happyDOM.close();
  }
});
