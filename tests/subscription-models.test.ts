import { expect, test } from "bun:test";
import type { Vault } from "../src/db/vault.js";
import { accounts } from "../src/gateway/subscriptions/accounts.js";
import { MemoryRecords } from "./support/evaluation-vault.js";

const plan = (id: string, subscription: string, ids: string[] | undefined) => ({
  id,
  kind: "dari-link",
  auth: subscription === "openai_codex" ? "codex-login" : "claude-login",
  subscription,
  name: id,
  createdAt: new Date(0).toISOString(),
  ...(ids ? { linkModels: { models: ids.map((model) => ({ id: model })), prefixes: [] } } : {}),
});

test("a saved plan gains the models a newer SDK lists and keeps the ones it had", async () => {
  const records = new MemoryRecords();
  await records.write(
    "subscriptions/index",
    [
      plan("saved", "anthropic_claude_code", ["anthropic/claude-fable-5-1"]),
      plan("new", "anthropic_claude_code", undefined),
    ],
    0,
  );
  for (const id of ["saved", "new"])
    await records.write(
      `subscriptions/account/${id}`,
      { provider: "anthropic_claude_code", accessToken: "a", refreshToken: "r" },
      0,
    );
  const vault = {
    memberRecords: (_owner: unknown, run: (store: MemoryRecords) => unknown) => run(records),
  } as unknown as Vault;
  const open = () => accounts(vault, { orgId: 1, userId: 1 }).list();
  const [saved, fresh] = await open();
  const ids = (account: typeof saved) => account?.linkModels?.models.map((model) => model.id);
  expect(ids(saved)?.[0]).toBe("anthropic/claude-fable-5-1");
  for (const account of [saved, fresh]) {
    expect(ids(account)).toContain("anthropic/claude-opus-5-6");
    // The SDK's list retired it; Claude plans still serve it.
    expect(ids(account)).toContain("anthropic/claude-opus-5-5");
  }
  const version = (await records.read("subscriptions/index"))?.version;
  expect(await open()).toEqual([saved, fresh] as never);
  expect((await records.read("subscriptions/index"))?.version).toBe(version);
});
