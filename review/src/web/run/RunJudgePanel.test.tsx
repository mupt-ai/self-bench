import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import type { CredentialInfo } from "../../../../src/db/credentials";
import { judgeCredentials, RunJudgePanel } from "./RunJudgePanel";

const credentials = [
  { id: "openai", name: "OpenAI", kind: "openai", auth: "api-key", createdAt: "" },
  { id: "anthropic", name: "Anthropic", kind: "anthropic", auth: "api-key", createdAt: "" },
  { id: "claude", name: "Claude Sign-In", kind: "anthropic", auth: "claude-login", createdAt: "" },
  { id: "router", name: "OpenRouter", kind: "openrouter", auth: "api-key", createdAt: "" },
  { id: "managed-model", name: "Managed", kind: "openrouter", auth: "api-key", createdAt: "" },
  {
    id: "dari",
    name: "Dari · ChatGPT",
    kind: "dari-link",
    auth: "dari-link",
    createdAt: "",
    linkModels: { models: [{ id: "openai/gpt-5.5" }], prefixes: [] },
  },
  {
    id: "dari-claude",
    name: "Dari · Claude",
    kind: "dari-link",
    auth: "dari-link",
    createdAt: "",
    linkModels: {
      models: [{ id: "anthropic/claude-sonnet-5-5", only: "claude-code" }],
      prefixes: [],
    },
  },
  {
    id: "codex",
    name: "Plan",
    kind: "dari-link",
    auth: "codex-login",
    subscription: "openai_codex",
    createdAt: "",
    linkModels: { models: [{ id: "openai/gpt-6.1-terra", only: "codex" }], prefixes: [] },
  },
  {
    id: "work",
    name: "Work",
    kind: "dari-link",
    auth: "claude-login",
    subscription: "anthropic_claude_code",
    createdAt: "",
    linkModels: {
      models: [{ id: "anthropic/claude-sonnet-5-5", only: "claude-code" }],
      prefixes: [],
    },
  },
] as CredentialInfo[];

test("a Dari connection or any provider's or gateway's API key can call the judge", () => {
  // A sign-in, the platform's managed key, and Claude plans alone never call a judge.
  expect(judgeCredentials(credentials).map((entry) => entry.id)).toEqual([
    "openai",
    "anthropic",
    "router",
    "dari",
    "codex",
  ]);
});

test("the judge panel says what the judge reads, and offers the keys that can call it", () => {
  const render = (available: CredentialInfo[]) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <RunJudgePanel
          pages="/benchmarks/law/lab"
          needs={{ variables: ["ANTHROPIC_API_KEY"], required: ["ANTHROPIC_API_KEY"] }}
          credentials={available}
          value={undefined}
          onChange={() => {}}
          disabled={false}
        />
      </MemoryRouter>,
    );
  const html = render(credentials);
  expect(html).toContain("LLM Judge");
  expect(html).toContain("ANTHROPIC_API_KEY");
  expect(html).toContain('<option value="anthropic">Anthropic</option>');
  expect(html).not.toContain("Claude Sign-In");
  expect(html).toContain('<option value="dari">Dari · ChatGPT</option>');
  expect(html).toContain('<option value="codex">Plan (Codex Subscription)</option>');
  expect(html).not.toContain("Work");
  const none = render(credentials.slice(2, 3));
  expect(none).toContain("None of your credentials can call this judge.");
  expect(none).toContain("Add an API Key");
});
