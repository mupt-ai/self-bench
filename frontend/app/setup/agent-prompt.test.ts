import { expect, test } from "bun:test";
import { agentPrompt } from "./agent-prompt";

test("the prompt names the workspace, and the deployment only when self-hosted", () => {
  expect(agentPrompt("https://app.selfbench.dev", "acme")).toContain("sbench guide --org acme\n");
  expect(agentPrompt("https://bench.example", "acme")).toContain(
    "sbench guide --org acme --api-url https://bench.example\n",
  );
});
