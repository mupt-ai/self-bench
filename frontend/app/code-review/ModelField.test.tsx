import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { CredentialInfo } from "../../../src/db/credentials";
import type { CatalogModel } from "../../../src/gateway/catalog";
import { installGlobals } from "../../shared/test-globals";
import { ModelField } from "./ModelField";
import { emptyModel, type ReviewModel } from "./review-models";

test("one saved gateway key can be picked automatically for three model vendors", async () => {
  const browser = new Window();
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
  const key: CredentialInfo = {
    id: "gateway",
    name: "Workspace Gateway",
    kind: "openrouter",
    auth: "api-key",
    createdAt: "",
  };
  const choices = ["openai", "anthropic", "google"].map((vendor) => ({
    id: `${vendor}/fixture`,
    label: vendor,
    provider: "openrouter",
    source: "fixture",
    model: `${vendor}/fixture`,
    harnesses: ["pi"],
  })) satisfies CatalogModel[];
  const picked: ReviewModel[] = [];
  try {
    await act(async () => {
      root.render(
        choices.map((model, index) => (
          <ModelField
            key={model.id}
            name={`Reviewer ${index + 1}`}
            keys={[key]}
            models={[model]}
            value={emptyModel}
            onChange={(next) => picked.push(next)}
          />
        )),
      );
    });
    for (const trigger of container.querySelectorAll<HTMLButtonElement>(
      '[aria-haspopup="listbox"]',
    )) {
      await act(async () => trigger.click());
      await act(async () => container.querySelector<HTMLButtonElement>('[role="option"]')?.click());
    }
    expect(picked).toEqual(choices.map(({ id }) => ({ credentialId: key.id, model: id })));
  } finally {
    await act(async () => root.unmount());
    uninstall();
    browser.close();
  }
});
