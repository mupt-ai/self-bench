import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Account } from "../../../src/gateway/subscriptions/accounts";
import { installGlobals } from "../../shared/test-globals";
import { PersonalSubscriptions } from "./PersonalSubscriptions";

let browser: Window;
let root: Root;
let restoreGlobals: () => void;
const resets = new Date(Date.now() + 60 * 60_000).toISOString();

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

const account = (id: string, name: string) =>
  ({ id, name, subscription: "anthropic_claude_code" }) as unknown as Account;

test("each account shows its limits, or why they could not be read", async () => {
  const paths: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    paths.push(String(input));
    return Response.json({
      accounts: [
        {
          id: "a",
          limits: [
            { minutes: 300, utilization: 0.4, resetsAt: resets },
            { minutes: 10_080, utilization: 1, resetsAt: resets },
          ],
        },
        { id: "b", limits: [], error: "Could not read this account's limits." },
      ],
    });
  }) as unknown as typeof fetch;
  await act(async () =>
    root.render(
      <PersonalSubscriptions
        org="avyay"
        accounts={[account("a", "Work"), account("b", "Personal")]}
        refresh={async () => {}}
      />,
    ),
  );
  await act(async () => {});
  expect(paths).toEqual(["/api/orgs/avyay/subscriptions/limits"]);
  const used = (label: string) =>
    document.querySelector(`[role="meter"][aria-label="${label} Usage"]`);
  expect(used("5 Hour")?.getAttribute("aria-valuenow")).toBe("40");
  expect(used("Weekly")?.getAttribute("aria-valuenow")).toBe("100");
  expect(document.body.textContent).toContain("Limit Reached");
  expect(document.body.textContent).toContain("Could not read this account's limits.");
});
