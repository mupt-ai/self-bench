import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { CredentialInfo } from "../../../src/db/credentials";
import type { DariLinkStatus } from "../../../src/gateway/dari-link/connection";
import { installGlobals } from "../../shared/test-globals";
import { DariPlans } from "./DariPlans";

let browser: Window;
let root: Root;
let restoreGlobals: () => void;
const resets = new Date(Date.now() + 20 * 24 * 60 * 60_000).toISOString();

beforeEach(() => {
  browser = new Window({ url: "https://selfbench.test" });
  const globals = {
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: globalThis.fetch,
  };
  const uninstall = installGlobals(globals);
  restoreGlobals = uninstall;
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  restoreGlobals();
  await browser.happyDOM.close();
});

const key = {
  id: "plan-key",
  kind: "dari_api_key",
  title: "Dari API Key",
  plan: "Team Key",
  account_email: null,
  available_at: null,
  usage: [],
};

async function show(plans: Extract<DariLinkStatus, { plans: unknown }>["plans"]) {
  globalThis.fetch = (async () =>
    Response.json({ manageUrl: "https://dari.dev/link", plans })) as unknown as typeof fetch;
  await act(async () =>
    root.render(<DariPlans org="avyay" credential={{ id: "cred-1" } as CredentialInfo} />),
  );
  await act(async () => {});
}

test("an API key with a monthly limit shows its spend as a bar", async () => {
  await show([
    { ...key, state: "ready", spent_usd: 12.5, monthly_limit_usd: 50, limit_resets_at: resets },
  ]);
  const meter = document.querySelector('[role="meter"][aria-label="Monthly Spend Usage"]');
  expect(meter?.getAttribute("aria-valuenow")).toBe("25");
  expect(document.body.textContent).toContain("$12.50 / $50");
  expect(document.body.textContent).not.toContain("At Limit");
});

test("a key without a limit shows no spend bar", async () => {
  await show([{ ...key, state: "ready", spent_usd: 3, monthly_limit_usd: null }]);
  expect(document.querySelector('[role="meter"]')).toBeNull();
});

test("a key at its owner's limit says so, and its bar is full", async () => {
  await show([
    { ...key, state: "user_limit", spent_usd: 50, monthly_limit_usd: 50, limit_resets_at: resets },
  ]);
  expect(document.body.textContent).toContain("At Limit Until");
  const meter = document.querySelector('[role="meter"][aria-label="Monthly Spend Usage"]');
  expect(meter?.getAttribute("aria-valuenow")).toBe("100");
});

test("a plan says who keeps its sign-in, and asks for a reconnect when Dari lost it", async () => {
  const plan = {
    ...key,
    id: "plan-chatgpt",
    kind: "openai_codex",
    title: "ChatGPT",
    plan: "Pro",
    account_email: "ada@example.com",
  };
  await show([
    { ...plan, state: "ready", kept_by: "app" },
    {
      ...plan,
      id: "plan-moved",
      account_email: "grace@example.com",
      state: "unavailable",
      reason: "credentials_missing",
      kept_by: "app",
    },
  ]);
  expect(document.body.textContent).toContain("Kept by SelfBench");
  expect(document.body.textContent).toContain("Reconnect Needed");
  expect(document.body.textContent).not.toContain("At Limit");
});
