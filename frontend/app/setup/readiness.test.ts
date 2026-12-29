import { expect, test } from "bun:test";
import type { CredentialInfo } from "../../../src/db/credentials";
import { setupCoverage } from "./readiness";

const credential = (kind: CredentialInfo["kind"], auth: CredentialInfo["auth"] = "api-key") => ({
  kind,
  auth,
});

/** A member's own Claude Code subscription, serving these ids. */
const subscription = (...ids: { id: string; only?: "claude-code" }[]) => ({
  kind: "dari-link" as const,
  auth: "claude-login" as const,
  subscription: "anthropic_claude_code" as const,
  linkModels: { models: ids, prefixes: [] },
});

/** A member's own Codex subscription, serving these ids. */
const codexSubscription = (...ids: { id: string; only?: "codex" }[]) => ({
  kind: "dari-link" as const,
  auth: "codex-login" as const,
  subscription: "openai_codex" as const,
  linkModels: { models: ids, prefixes: [] },
});

test("Claude subscriptions count for trials only, while Codex subscriptions cover both trials and generation", () => {
  const claude = setupCoverage([
    subscription({ id: "anthropic/claude-sonnet-5-5", only: "claude-code" }),
  ]);
  expect(claude.evaluate.model).toBeTrue();
  expect(claude.generate.model).toBeFalse();

  const codex = setupCoverage([codexSubscription({ id: "openai/gpt-6.2-sol", only: "codex" })]);
  expect(codex.evaluate.model).toBeTrue();
  expect(codex.generate.model).toBeTrue();
});

test("setup coverage follows what generation and evaluation each accept", () => {
  const cases: [string, ReturnType<typeof credential>[], object, string][] = [
    ["nothing", [], {}, "generate -- evaluate --"],
    [
      "a retired Dari Link connection and E2B",
      [credential("dari-link", "dari-link"), credential("e2b")],
      {},
      "generate -s evaluate -s",
    ],
    [
      "Codex subscription and E2B",
      [codexSubscription({ id: "openai/gpt-6.2-sol", only: "codex" }), credential("e2b")],
      {},
      "generate ms evaluate ms",
    ],
    // A Claude plan serves only Claude Code, which generation never runs: it only evaluates.
    [
      "Claude subscription and E2B",
      [subscription({ id: "anthropic/claude-sonnet-5-5", only: "claude-code" }), credential("e2b")],
      {},
      "generate -s evaluate ms",
    ],
    [
      "Anthropic key and Daytona",
      [credential("anthropic"), credential("daytona")],
      {},
      "generate ms evaluate ms",
    ],
    [
      "OpenRouter key and Vercel",
      [credential("openrouter"), credential("vercel")],
      {},
      "generate ms evaluate ms",
    ],
    ["custom endpoint", [credential("custom")], {}, "generate -- evaluate m-"],
    ["managed access", [], { models: true, sandbox: true }, "generate ms evaluate ms"],
    // A deployment's own Docker covers the sandbox half with no credential.
    [
      "key on local Docker",
      [credential("anthropic")],
      { sandbox: true },
      "generate ms evaluate ms",
    ],
  ];
  for (const [name, credentials, managed, expected] of cases) {
    const { generate, evaluate } = setupCoverage(credentials, managed);
    const mark = (coverage: { model: boolean; sandbox: boolean }) =>
      `${coverage.model ? "m" : "-"}${coverage.sandbox ? "s" : "-"}`;
    expect(`generate ${mark(generate)} evaluate ${mark(evaluate)}`, name).toBe(expected);
  }
});
