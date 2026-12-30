import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { dariRouterId } from "../src/db/credential-endpoints.js";
import { credentialSchema } from "../src/db/credentials.js";
import { credentials } from "../src/db/schema.js";
import { createVault } from "../src/db/vault.js";
import { testDatabase } from "./support/site-fixture.js";

const key = "a".repeat(64);

test("a request still carrying an OpenRouter management key is accepted and the key is not stored", async () => {
  const database = await testDatabase();
  try {
    const { credentials: store } = createVault(database.db, key);
    // Clients written before the gateway still send it; the schema must not refuse them.
    const draft = credentialSchema.parse({
      name: "OpenRouter",
      kind: "openrouter",
      auth: "api-key",
      value: "inference-secret",
      managementKey: "management-secret",
    });
    const saved = await store.create(1, draft, {});
    expect(JSON.stringify(saved)).not.toContain("management-secret");
    const [row] = await database.db.select().from(credentials).where(eq(credentials.id, saved.id));
    expect(JSON.stringify(row)).not.toContain("management-secret");
    expect(await store.secret(1, saved.id)).toEqual({ value: "inference-secret" });
    // Other unknown fields are still refused.
    expect(() =>
      credentialSchema.parse({ name: "x", kind: "openrouter", value: "v", unknownField: 1 }),
    ).toThrow();
  } finally {
    await database.close();
  }
});

test("credentials are sealed per row, org-scoped, idempotent by ID and soft-deleted", async () => {
  const database = await testDatabase();
  try {
    const { credentials: store } = createVault(database.db, key);
    const draft = { name: "Model", kind: "openai", auth: "api-key", value: "row-secret" } as const;
    const id = crypto.randomUUID();
    const saved = await store.create(1, draft, {}, id);
    expect(await store.create(1, { ...draft, name: "Retry" }, {}, id)).toEqual(saved);
    await expect(store.create(2, draft, {}, id)).rejects.toThrow("already used");
    const [row] = await database.db.select().from(credentials).where(eq(credentials.id, id));
    expect(row?.secret).not.toContain("row-secret");
    expect(await store.secret(1, id)).toEqual({ value: "row-secret" });
    expect(await store.find(2, id)).toBeUndefined();
    expect(await store.secret(2, id)).toBeUndefined();
    // A sealed secret copied onto another row fails the integrity check.
    const other = await store.create(1, { ...draft, value: "other" }, {});
    await database.db
      .update(credentials)
      .set({ secret: row?.secret ?? "" })
      .where(eq(credentials.id, other.id));
    await expect(store.secret(1, other.id)).rejects.toThrow("integrity");
    await expect(
      createVault(database.db, "b".repeat(64)).credentials.secret(1, id),
    ).rejects.toThrow("integrity");
    await store.remove(1, id);
    expect(await store.find(1, id)).toBeUndefined();
    expect((await store.list(1)).map((item) => item.id)).toEqual([other.id]);
    await expect(store.remove(1, id)).rejects.toThrow("not found");
  } finally {
    await database.close();
  }
});

test("sandbox and model credentials keep their limit on sandboxes using them at once", async () => {
  const database = await testDatabase();
  try {
    const { credentials: store } = createVault(database.db, key);
    const sandbox = await store.create(
      1,
      {
        name: "E2B",
        kind: "e2b",
        auth: "api-key",
        value: "e2b-secret",
        maxSandboxes: 20,
        maxTotalMemoryMb: 512000,
      },
      {},
    );
    expect(sandbox.maxSandboxes).toBe(20);
    expect(sandbox.maxTotalMemoryMb).toBe(512000);
    await store.limit(1, sandbox.id, 8192, "maxTotalMemoryMb");
    expect(await store.find(1, sandbox.id)).toMatchObject({
      maxTotalMemoryMb: 8192,
      maxSandboxes: 20,
    });
    await expect(store.limit(1, sandbox.id, 1.5, "maxTotalMemoryMb")).rejects.toThrow();
    await store.limit(1, sandbox.id, undefined, "maxTotalMemoryMb");
    expect(await store.find(1, sandbox.id)).not.toHaveProperty("maxTotalMemoryMb");
    await store.limit(1, sandbox.id, 8);
    expect((await store.find(1, sandbox.id))?.maxSandboxes).toBe(8);
    await store.limit(1, sandbox.id, undefined);
    expect(await store.find(1, sandbox.id)).not.toHaveProperty("maxSandboxes");
    await expect(store.limit(1, sandbox.id, 0)).rejects.toThrow();
    await expect(store.limit(2, sandbox.id, 8)).rejects.toThrow("not found");
    await store.rename(1, sandbox.id, "  Team E2B ");
    expect((await store.find(1, sandbox.id))?.name).toBe("Team E2B");
    await expect(store.rename(1, sandbox.id, " ")).rejects.toThrow();
    await expect(store.rename(2, sandbox.id, "Other")).rejects.toThrow("not found");
    // Builds are limited apart from sandboxes.
    await store.limit(1, sandbox.id, 10, "maxBuilds");
    expect((await store.find(1, sandbox.id))?.maxBuilds).toBe(10);
    expect(await store.find(1, sandbox.id)).not.toHaveProperty("maxSandboxes");
    await store.limit(1, sandbox.id, undefined, "maxBuilds");
    expect(await store.find(1, sandbox.id)).not.toHaveProperty("maxBuilds");
    await expect(store.limit(1, sandbox.id, 0, "maxBuilds")).rejects.toThrow();
    await expect(store.limit(2, sandbox.id, 8, "maxBuilds")).rejects.toThrow("not found");
    const model = await store.create(
      1,
      { name: "Model", kind: "openai", auth: "api-key", value: "k", maxSandboxes: 8 } as const,
      {},
    );
    expect(model.maxSandboxes).toBe(8);
    await expect(store.limit(1, model.id, 4096, "maxTotalMemoryMb")).rejects.toThrow("sandbox");
    await store.limit(1, model.id, 4);
    expect((await store.find(1, model.id))?.maxSandboxes).toBe(4);
  } finally {
    await database.close();
  }
});

test("a custom endpoint saves its model IDs so the Run page can offer them", async () => {
  const database = await testDatabase();
  try {
    const { credentials: store } = createVault(database.db, key);
    const env = { SELFBENCH_CUSTOM_MODEL_HOSTS: "api.shift.ac" };
    const shift = await store.create(
      1,
      {
        name: "Shift",
        kind: "custom",
        auth: "api-key",
        value: "shift-key",
        endpoint: "https://api.shift.ac/v1",
        models: [" shift-1 ", "", "shift-1"],
      },
      env,
    );
    // Trimmed, blank and repeated IDs dropped.
    expect(shift.models).toEqual(["shift-1"]);
    await store.saveModels(1, shift.id, ["shift-1", "shift-1-fast"]);
    expect((await store.find(1, shift.id))?.models).toEqual(["shift-1", "shift-1-fast"]);
    await store.saveModels(1, shift.id, []);
    expect(await store.find(1, shift.id)).not.toHaveProperty("models");
    await expect(store.saveModels(1, shift.id, ["has space"])).rejects.toThrow();
    await expect(store.saveModels(2, shift.id, ["shift-1"])).rejects.toThrow("not found");
    // Only a custom endpoint names its own models.
    const openai = await store.create(
      1,
      { name: "OpenAI", kind: "openai", auth: "api-key", value: "k" },
      {},
    );
    await expect(store.saveModels(1, openai.id, ["gpt-6-astra"])).rejects.toThrow("custom");
    expect(
      credentialSchema.safeParse({ name: "O", kind: "openai", value: "k", models: ["x"] }).success,
    ).toBe(false);
  } finally {
    await database.close();
  }
});

test("saved model IDs must be ones a batch accepts", () => {
  expect(
    credentialSchema.safeParse({
      name: "Shift",
      kind: "custom",
      value: "k",
      endpoint: "https://api.shift.ac/v1",
      models: ["-shift", "shift-1"],
    }).success,
  ).toBe(false);
  expect(
    credentialSchema.safeParse({
      name: "Shift",
      kind: "custom",
      value: "k",
      endpoint: "https://api.shift.ac/v1",
      models: ["has space"],
    }).success,
  ).toBe(false);
  expect(
    credentialSchema.safeParse({
      name: "Shift",
      kind: "custom",
      value: "k",
      endpoint: "https://api.shift.ac/v1",
      models: ["shift-1", "", "org/router:fast"],
    }).success,
  ).toBe(true);
});

test("a Dari credential's router id, none for the default router", () => {
  expect(dariRouterId(undefined)).toBeUndefined();
  expect(dariRouterId("https://routing.dari.dev/v1")).toBeUndefined();
  expect(dariRouterId("https://routing.dari.dev/rtr_abc/chat/completions")).toBe("rtr_abc");
});

test("replacing a sealed key retains its row and metadata", async () => {
  const database = await testDatabase();
  try {
    const store = createVault(database.db, key).credentials;
    const saved = await store.create(
      1,
      {
        name: "Team",
        kind: "custom",
        auth: "api-key",
        value: "old-synthetic",
        endpoint: "https://example.com/v1",
        headers: { "X-Test": "synthetic-header" },
        models: ["example"],
        maxSandboxes: 4,
      },
      { SELFBENCH_CUSTOM_MODEL_HOSTS: "example.com" },
    );
    await store.replaceSecret(1, saved.id, {
      value: "new-synthetic",
      headers: { "X-Test": "synthetic-header" },
    });
    expect(await store.find(1, saved.id)).toEqual(saved);
    expect(await store.secret(1, saved.id)).toEqual({
      value: "new-synthetic",
      headers: { "X-Test": "synthetic-header" },
    });
    await expect(store.replaceSecret(2, saved.id, { value: "wrong" })).rejects.toThrow(
      "Credential not found",
    );
    expect((await store.secret(1, saved.id))?.value).toBe("new-synthetic");
  } finally {
    await database.close();
  }
});
