import { expect, test } from "bun:test";
import { HttpError as GatewayHttpError } from "@mupt-ai/dari-gateway/http/errors";
import { eq } from "drizzle-orm";
import { verifiedKey } from "../src/api/model-keys.js";
import { credentialSchema } from "../src/db/credentials.js";
import { vaultBox } from "../src/db/encrypted-records.js";
import { credentials } from "../src/db/schema.js";
import { createVault } from "../src/db/vault.js";
import { createSecretBox } from "../src/lib/crypto.js";
import { evaluationEnv, evaluationServer } from "./support/evaluation-fixture.js";
import { testDatabase } from "./support/site-fixture.js";

// Model API keys as SelfBench saves them: checked with their own provider (never Dari), named by
// their last four characters and fingerprint, and sealed with the credential key ring.

const OLD = "a".repeat(64);
const NEW = "b".repeat(64);
const OPENAI_KEY = "sk-proj-abcdefghijklmnop1234";
const post = (value: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(value) });
const draft = (kind: string, value: string) =>
  credentialSchema.parse({ name: kind, kind, auth: "api-key", value });
const answering = (status: number, seen: string[] = []) =>
  (async (input: string | URL | Request) => {
    seen.push(String(input));
    return new Response("{}", { status });
  }) as unknown as typeof fetch;

test("a key is checked with its own provider: refused when malformed or rejected, kept on an outage", async () => {
  const seen: string[] = [];
  await expect(
    verifiedKey(draft("openai", "not-a-key"), 7, {}, { fetch: answering(200, seen) }),
  ).rejects.toThrow("not an OpenAI key");
  // A Claude plan's sign-in is not an API key, and a shape refusal never reaches the provider.
  await expect(
    verifiedKey(
      draft("anthropic", "sk-ant-oat01-abcdefghijklmnop"),
      7,
      {},
      { fetch: answering(200, seen) },
    ),
  ).rejects.toThrow("plan's sign-in");
  expect(seen).toEqual([]);
  await expect(
    verifiedKey(draft("openai", OPENAI_KEY), 7, {}, { fetch: answering(401, seen) }),
  ).rejects.toThrow("OpenAI did not accept that key");
  expect(seen).toEqual(["https://api.openai.com/v1/models"]);
  const outage = (async () => {
    throw new Error("connect ECONNREFUSED");
  }) as unknown as typeof fetch;
  const kept = await verifiedKey(draft("openai", OPENAI_KEY), 7, {}, { fetch: outage });
  expect(kept.draft.value).toBe(OPENAI_KEY);
  expect(kept.named).toEqual({
    last4: "1234",
    fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/),
  });
  // A sandbox account is not a model key: saved as given, unnamed.
  expect(await verifiedKey(draft("e2b", "e2b_key"), 7, {}, { fetch: outage })).toEqual({
    draft: draft("e2b", "e2b_key"),
  });
});

test("a Bedrock role is assumed with the org's own external ID, where the deployment can assume roles", async () => {
  const role = JSON.stringify({
    region: "us-west-2",
    roleArn: "arn:aws:iam::123456789012:role/SelfBench",
    externalId: "someone-elses-id",
  });
  await expect(verifiedKey(draft("amazon-bedrock", role), 7, {})).rejects.toThrow(
    "cannot assume AWS roles",
  );
  const env = { DARI_AWS_ASSUME_ROLE_ACCESS_KEY_ID: "AKIAEXAMPLE" };
  // The deployment's own AWS credentials failing is its operator's to fix, not the user's role.
  const misconfigured = verifiedKey(draft("amazon-bedrock", role), 7, env, {
    assumeRole: async () => {
      throw new GatewayHttpError(500, "no AWS credentials", "configuration_error");
    },
  });
  await expect(misconfigured).rejects.toThrow("cannot assume AWS roles right now");
  const assumed: unknown[] = [];
  const saved = await verifiedKey(draft("amazon-bedrock", role), 7, env, {
    assumeRole: async (auth) => {
      assumed.push(auth);
      return {
        type: "aws_sigv4",
        access_key_id: "ASIA",
        secret_access_key: "s",
        session_token: "t",
        region: auth.region,
        expires_at: Date.now() + 60_000,
      };
    },
  });
  // The draft's external ID never stands: no org picks the ID another org's role trusts.
  expect(assumed).toEqual([
    {
      type: "aws_assume_role",
      role_arn: "arn:aws:iam::123456789012:role/SelfBench",
      external_id: "selfbench-7",
      region: "us-west-2",
    },
  ]);
  expect(JSON.parse(saved.draft.value)).toEqual({
    region: "us-west-2",
    roleArn: "arn:aws:iam::123456789012:role/SelfBench",
    externalId: "selfbench-7",
  });
  expect(saved.named?.last4).toBe("ench");
  // Access keys ask STS who they are; a Bedrock draft without a way to sign in is not one.
  const seen: string[] = [];
  const keys = JSON.stringify({
    region: "us-east-1",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  });
  await verifiedKey(draft("amazon-bedrock", keys), 7, {}, { fetch: answering(200, seen) });
  expect(seen).toEqual(["https://sts.amazonaws.com/"]);
  expect(
    credentialSchema.safeParse({
      name: "b",
      kind: "amazon-bedrock",
      value: '{"region":"us-east-1"}',
    }).success,
  ).toBe(false);
});

test("the credentials API names each model key it saves, and lists the key providers", async () => {
  const fixture = await evaluationServer();
  try {
    const url = "/api/orgs/avyay/credentials";
    const refused = await fixture.request(
      url,
      post({ name: "Bad", kind: "openai", value: "nope" }),
    );
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toContain("not an OpenAI key");
    const created = await fixture.request(
      url,
      post({ name: "OpenAI", kind: "openai", value: OPENAI_KEY }),
    );
    expect(created.status).toBe(201);
    const listed = await (await fixture.request(url)).json();
    const [saved] = listed.credentials;
    expect(saved).toMatchObject({ name: "OpenAI", last4: "1234" });
    expect(saved.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(listed)).not.toContain(OPENAI_KEY);
    expect(listed.keyProviders.map((provider: { id: string }) => provider.id)).toEqual([
      "openai",
      "anthropic",
      "meta",
      "openrouter",
      "vercel-ai-gateway",
      "amazon-bedrock",
    ]);
    // This deployment has no AWS credentials of its own, so it offers no Bedrock roles.
    expect(listed.bedrockExternalId).toBeNull();
  } finally {
    await fixture.close();
  }
  const roles = await evaluationServer(
    undefined,
    {},
    {
      ...evaluationEnv,
      DARI_GATEWAY_AWS_AMBIENT_AUTH: "true",
    },
  );
  try {
    const listed = await (await roles.request("/api/orgs/avyay/credentials")).json();
    expect(listed.bedrockExternalId).toMatch(/^selfbench-\d+$/);
  } finally {
    await roles.close();
  }
});

test("the key ring seals under its first key, opens under any, and still opens values sealed before it", async () => {
  const before = vaultBox(OLD);
  const sealed = before.seal("secret", "credentials/1");
  const rotated = vaultBox(`${NEW},${OLD}`);
  expect(rotated.open(sealed, "credentials/1")).toBe("secret");
  expect(rotated.current(sealed)).toBe(false);
  expect(rotated.current(rotated.seal("secret", "credentials/1"))).toBe(true);
  // A value is bound to its place.
  expect(() => rotated.open(sealed, "credentials/2")).toThrow();
  expect(() => vaultBox(NEW).open(sealed, "credentials/1")).toThrow();
  expect(() => vaultBox("not-a-key")).toThrow();

  const database = await testDatabase();
  try {
    const store = createVault(database.db, OLD).credentials;
    const saved = await store.create(1, draft("openai", OPENAI_KEY), {});
    // A row sealed before the key ring: base64 AES-GCM under the hex key, its id inside.
    const legacy = Buffer.from(
      createSecretBox(Buffer.from(OLD, "hex")).seal(
        JSON.stringify({ id: saved.id, secret: { value: "legacy-secret" } }),
      ),
    ).toString("base64");
    await database.db
      .update(credentials)
      .set({ secret: legacy })
      .where(eq(credentials.id, saved.id));
    expect(await createVault(database.db, `${NEW},${OLD}`).credentials.secret(1, saved.id)).toEqual(
      {
        value: "legacy-secret",
      },
    );
  } finally {
    await database.close();
  }
});
