import { afterEach, expect, spyOn, test } from "bun:test";
import { guideText } from "../src/api/cli/guide.js";
import { helpText } from "../src/api/cli/help.js";
import { runCli } from "../src/api/cli/main.js";

process.env.XDG_CONFIG_HOME = "/nonexistent/selfbench-test-config";
const environment = { ...process.env };
afterEach(() => {
  process.env = { ...environment };
});

/** Runs a credential command, answering each request with the next reply. */
async function credential(args: string[], replies: unknown[]) {
  process.env.SELFBENCH_API_URL = "http://selfbench.test";
  process.env.SELFBENCH_API_KEY = "sbk_test";
  const sent: unknown[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    expect(new URL(String(input)).pathname).toBe("/api/orgs/acme/subscriptions");
    if (init?.body) sent.push(JSON.parse(String(init.body)));
    return Response.json(replies.shift());
  }) as typeof globalThis.fetch);
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
  try {
    await runCli(["workspace", "credential", ...args, "--org", "acme", "--json"]);
    return { sent, reply: JSON.parse(lines.join("\n")) };
  } finally {
    log.mockRestore();
    fetch.mockRestore();
  }
}

test("connect returns the link and the finishing command at once, under a free name", async () => {
  const authorization = {
    type: "device_code",
    url: "https://provider.test/device",
    code: "ABCD-1234",
    interval: 5,
    expiresAt: "2099-01-01T00:00:00Z",
  };
  const { sent, reply } = await credential(
    ["connect", "codex"],
    [[{ subscription: "openai_codex", name: "Codex" }], { attempt: "a1", authorization }],
  );
  expect(sent).toEqual([{ kind: "openai_codex", name: "Codex 2" }]);
  expect(reply).toMatchObject({ attempt: "a1", authorization, name: "Codex 2" });
  expect(reply.next).toContain("ABCD-1234");
  expect(reply.next).toEndWith("sbench workspace credential finish a1");
});

test("finish polls Codex until approved, redeems Claude's code, and fails once expired", async () => {
  const codex = await credential(
    ["finish", "a1"],
    [{ status: "pending", retryAfter: 0 }, { status: "connected" }],
  );
  expect(codex.sent).toEqual([{ attempt: "a1" }, { attempt: "a1" }]);
  expect(codex.reply).toEqual({ status: "connected", id: "a1" });
  const claude = await credential(["finish", "a2", "--code", "x#y"], [{ status: "connected" }]);
  expect(claude.sent).toEqual([{ attempt: "a2", code: "x#y" }]);
  // A code the server hasn't settled is never reported as connected.
  await expect(
    credential(["finish", "a2", "--code", "x#y"], [{ status: "pending", retryAfter: 5 }]),
  ).rejects.toThrow("isn't finished");
  await expect(credential(["finish", "a1"], [{ status: "expired" }])).rejects.toThrow("expired");
});

test("disconnect removes the account", async () => {
  expect((await credential(["disconnect", "a1"], [[]])).sent).toEqual([{ remove: "a1" }]);
});

test("every command and flag the agent guide names is in the CLI's help", () => {
  const commands = guideText("https://app.test")
    .replaceAll("\\\n", " ")
    .split("\n")
    .filter((line) => line.startsWith("  sbench "));
  expect(commands.length).toBeGreaterThan(20);
  for (const line of commands) {
    const words = line.trim().split(/\s+/).slice(1);
    const end = words.findIndex((word) => !/^[a-z]+$/.test(word));
    let path = end < 0 ? words : words.slice(0, end);
    // `connect codex` names a plan and `org use` an argument, not commands of their own.
    if (path.includes("connect") && path[0] === "workspace" && path[1] === "credential")
      path = path.slice(0, 3);
    if (path[0] === "org") path = ["org"];
    const help = helpText(path);
    expect(help).toContain(`sbench ${path.join(" ")}`);
    for (const flag of line.match(/--[a-z-]+/g) ?? []) expect(help).toContain(flag);
  }
});
