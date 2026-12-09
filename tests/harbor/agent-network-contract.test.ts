import { expect } from "bun:test";
import { parse } from "smol-toml";
import { publicAgentNetwork } from "../../src/harnesses/harbor/task-safety.js";
import { runCommand } from "../../src/lib/process.js";
import { harbor, python } from "./support/contract.js";

// A published task's agent may use web tools exactly when Harbor gives it the public network, and
// the gateway serves the provider's hosted search on the same rule (webToolsAllowed). Checked
// against the installed Harbor's own resolution of the agent phase, so a change to its defaults
// fails here rather than silently taking search from a public benchmark, or giving it to one.

const TASKS = [
  "",
  '[environment]\nnetwork_mode = "public"',
  '[environment]\nnetwork_mode = "no-network"',
  "[environment]\nallow_internet = false",
  "[environment]\nallow_internet = true",
  '[agent]\nnetwork_mode = "allowlist"\nallowed_hosts = ["pypi.org"]',
  '[environment]\nnetwork_mode = "no-network"\n[agent]\nnetwork_mode = "public"',
  '[environment]\nnetwork_mode = "allowlist"\nallowed_hosts = ["pypi.org"]',
];

const RESOLVE = `
import json, sys, tomllib
from harbor.models.task.config import TaskConfig, VerifierEnvironmentMode
from harbor.models.trial.config import AgentConfig, EnvironmentConfig, VerifierConfig
from harbor.trial.network_policy import resolve_trial_network_plan
modes = []
for text in json.load(sys.stdin):
    plan = resolve_trial_network_plan(
        TaskConfig.model_validate(tomllib.loads(text)),
        AgentConfig(), EnvironmentConfig(), VerifierConfig(), None,
        verifier_mode=VerifierEnvironmentMode.SHARED,
    )
    modes.append(plan.agent_phase.network_mode.value == "public")
print(json.dumps(modes))
`;

harbor("a published task's agent network is public exactly when Harbor makes it so", async () => {
  const result = await runCommand(python as string, ["-W", "ignore", "-c", RESOLVE], {
    input: JSON.stringify(TASKS),
  });
  expect(TASKS.map((text) => publicAgentNetwork(parse(text)))).toEqual(JSON.parse(result.stdout));
});
