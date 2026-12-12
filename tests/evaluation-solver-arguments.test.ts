import { expect, test } from "bun:test";
import { gatewayTrial } from "../src/evaluation/trials/gateway.js";
import { solverTrialOptions } from "../src/evaluation/trials/solver-arguments.js";
import type { EvaluationInput } from "../src/evaluation/types.js";

test("solver invocation carries the trial's agent, model and arguments", () => {
  const options = solverTrialOptions(
    "/task",
    "/jobs",
    {
      agent: "harbor_gateway:GatewayCodex",
      model: "openai/gpt-6-astra",
      agentArguments: ["--agent-kwarg", "reasoning_effort=max"],
    },
    "e2b",
  );
  expect(options.agentArguments).toEqual(["--agent-kwarg", "reasoning_effort=max"]);
  expect(options.model).toBe("openai/gpt-6-astra");
  expect(options.agent).toBe("harbor_gateway:GatewayCodex");
});

test("Dari's router on a custom endpoint keeps explicit Chat Completions API style", () => {
  const input = {
    modelName: "openai/dari/routing",
    thinking: "high",
    credentials: { provider: "custom", auth: "api-key" },
  } as EvaluationInput;
  const env = { OPENAI_API_KEY: "key", OPENAI_BASE_URL: "https://routing.dari.dev/v1" };
  const pi = gatewayTrial(input, "pi", input.modelName, env);
  expect(pi.agentArguments).toEqual([
    "--agent-kwarg",
    "thinking=high",
    "--agent-kwarg",
    "model_api=openai-completions",
  ]);
  expect(pi.extraAllowedHosts).toEqual(["routing.dari.dev"]);
});

test("solver options preserve task path and cannot trigger author/oracle gates", () => {
  const options = solverTrialOptions(
    "/task space",
    "/jobs",
    { agent: "codex", model: "openai/test-model", agentArguments: [] },
    "docker",
  );
  expect(options.taskPath).toBe("/task space");
  expect(options.agent).toBe("codex");
  expect(options.agent).not.toBe("oracle");
  expect(options.agent).not.toBe("nop");
});
