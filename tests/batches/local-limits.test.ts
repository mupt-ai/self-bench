import { expect, test } from "bun:test";
import { localOutputs, localPayloadLimit } from "../../src/contracts/local-generation.js";
import { localGitHubApi } from "../../src/generation/local/context.js";

test("local PR reads and comparisons default to the repository's own GitHub host", () => {
  expect(localGitHubApi("https://github.com/team/project", "")).toBe("https://api.github.com");
  expect(localGitHubApi("https://enterprise.invalid/team/project", "")).toBe(
    "https://enterprise.invalid/api/v3",
  );
  expect(localGitHubApi("https://enterprise.invalid/team/project", "https://api.invalid/v3/")).toBe(
    "https://api.invalid/v3",
  );
});

test("even maximal escaped author files fit in the completion request", () => {
  const result = localOutputs.authoring.parse(
    Object.fromEntries(
      Object.keys(localOutputs.authoring.shape).map((name) => [name, "\u0001".repeat(120_000)]),
    ),
  );
  const body = JSON.stringify({
    action: "complete",
    id: "x".repeat(36),
    lease: "y".repeat(36),
    result,
  });
  expect(Buffer.byteLength(body)).toBeLessThan(localPayloadLimit);
});
