import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import type { CredentialInfo } from "../../../../src/db/credentials";
import { installGlobals } from "../../test-globals";
import { SetupDialog } from "./SetupDialog";

const claude: CredentialInfo = {
  id: "claude",
  name: "Dari · a@example.com",
  kind: "dari-link",
  auth: "dari-link",
  createdAt: "",
  linkModels: { models: [{ id: "anthropic/claude-opus-5-5", only: "claude-code" }], prefixes: [] },
};
const chatgpt: CredentialInfo = {
  id: "chatgpt",
  name: "Dari · b@example.com",
  kind: "dari-link",
  auth: "dari-link",
  createdAt: "",
  linkModels: { models: [{ id: "openai/gpt-6-astra" }], prefixes: [] },
};
const modal: CredentialInfo = {
  id: "modal",
  name: "Modal",
  kind: "modal",
  auth: "api-key",
  createdAt: "",
};
const dariLink = {
  gatewayUrl: "https://routing.dari.test",
  clientId: "lnk_selfbench",
  redirectUri: "https://selfbench.test/api/dari-link/callback",
};

let browser: Window;
let container: HTMLDivElement;
let root: Root;
let restore: () => void;
let posts: { url: string; body: unknown }[];
const refresh = mock(async () => {});
const onClose = mock(() => {});

beforeEach(() => {
  browser = new Window({ url: "https://selfbench.test" });
  const globals = {
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const uninstall = installGlobals(globals);
  posts = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    posts.push({ url: String(input), body: JSON.parse(String(init?.body ?? "null")) });
    return Response.json({});
  }) as typeof globalThis.fetch);
  restore = () => {
    fetch.mockRestore();
    uninstall();
  };
  refresh.mockClear();
  onClose.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  restore();
  await browser.happyDOM.close();
});

async function render(
  credentials: CredentialInfo[],
  canManage = true,
  config: typeof dariLink | null = dariLink,
) {
  await act(async () => {
    root.render(
      <MemoryRouter>
        <SetupDialog
          org="team"
          credentials={credentials}
          canManage={canManage}
          dariLink={config}
          refresh={refresh}
          onClose={onClose}
        />
      </MemoryRouter>,
    );
  });
}

const heading = () => container.querySelector("#setup-title")?.textContent;
const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent?.trim()) === label,
  );

async function click(label: string) {
  const found = button(label);
  if (!found) throw new Error(`Missing button: ${label}`);
  await act(async () => found.click());
}

/** React's legacy change detection in these tests: focus, set the value, then key up. */
async function type(id: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`#${id}`);
  if (!input) throw new Error(`Missing field: ${id}`);
  Object.assign(input, { attachEvent() {}, detachEvent() {} });
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
  const event = (name: string) => new browser.Event(name, { bubbles: true }) as unknown as Event;
  await act(async () => input.dispatchEvent(event("focusin")));
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(event("keyup"));
  });
}

async function submit() {
  await act(async () => {
    container
      .querySelector("form")
      ?.dispatchEvent(
        new browser.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
      );
  });
}

test("a new org starts at its models: an API key saved here, or a plan connected with Dari", async () => {
  await render([]);
  expect(heading()).toBe("Connect Your Models");
  expect(button("Connect OpenAI")).toBeDefined();
  expect(button("Connect with Dari")).toBeDefined();
  expect(button("Skip for Now")).toBeDefined();
  // No provider sign-in is pasted here: plans connect only on Dari.
  expect(container.textContent).not.toContain("Sign-In");
});

test("an API key saves straight to SelfBench, without Dari, and moves on to sandboxes", async () => {
  await render([]);
  await click("Connect Anthropic");
  await type("setup-secret", "sk-ant-api-1");
  await submit();
  expect(posts).toEqual([
    {
      url: "/api/orgs/team/credentials",
      body: { name: "Anthropic", kind: "anthropic", auth: "api-key", value: "sk-ant-api-1" },
    },
  ]);
  expect(heading()).toBe("Choose Where Tasks Run");
});

test("without Dari Link on the deployment, the first step offers API keys alone", async () => {
  await render([], true, null);
  expect(button("Connect with Dari")).toBeUndefined();
  expect(button("Connect OpenAI")).toBeDefined();
  expect(container.textContent).not.toContain("Dari");
});

test("without Dari Link, what is missing names only an API key, never a plan", async () => {
  await render([], false, null);
  expect(container.textContent).toContain("Needs a model API key.");
  expect(container.textContent).toContain("to connect a model API key, and a sandbox.");
  expect(container.textContent).not.toContain("plan");
});

test("after connecting a Claude plan, a sandbox finishes evaluation but not generation", async () => {
  await render([claude]);
  expect(heading()).toBe("Choose Where Tasks Run");
  await click("Connect Modal");
  await type("setup-tokenId", "ak-1");
  await type("setup-secret", "as-1");
  await submit();
  expect(posts).toEqual([
    {
      url: "/api/orgs/team/credentials",
      body: { name: "Modal", kind: "modal", auth: "api-key", value: "as-1", tokenId: "ak-1" },
    },
  ]);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(heading()).toBe("Almost There");
  expect(container.textContent).toContain(
    "Needs a model that can write tasks, such as a model API key or a ChatGPT plan connected with Dari. Claude and Muse plans only run evaluations.",
  );
});

test("an OpenAI API key alone, with a sandbox, is ready to generate and evaluate", async () => {
  const openai: CredentialInfo = { ...modal, id: "openai", name: "OpenAI", kind: "openai" };
  await render([openai, modal], true, null);
  expect(heading()).toBe("You're Set");
});

test("a ChatGPT plan connected with Dari, and a sandbox, is ready to generate and evaluate", async () => {
  await render([chatgpt, modal]);
  expect(heading()).toBe("You're Set");
  expect(container.textContent).not.toContain("Needs a model");
  expect(container.textContent).toContain("Ready.");
});

test("members see what is missing and who can connect it, without connect actions", async () => {
  await render([], false);
  expect(heading()).toBe("Setup Needs an Admin");
  expect(button("Connect with Dari")).toBeUndefined();
  await click("Done");
  expect(onClose).toHaveBeenCalledTimes(1);
});
