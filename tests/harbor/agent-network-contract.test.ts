import { expect, test } from "bun:test";
import { parse } from "smol-toml";
import { resolveAgentNetwork } from "../../src/harbor/tasks/task-config.js";
import { publicAgentNetwork } from "../../src/harbor/tasks/task-safety.js";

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

test("publicAgentNetwork matches the native runner's resolved agent network policy", () => {
  for (const text of TASKS) {
    const config = parse(text);
    expect(publicAgentNetwork(config)).toBe(resolveAgentNetwork(config).mode === "public");
  }
});
