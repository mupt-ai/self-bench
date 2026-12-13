import { expect, test } from "bun:test";
import type { CredentialInfo } from "../../src/db/credentials.js";
import { judgeCredentialRefusal } from "../../src/evaluation/trials/judge.js";
import { signTrialKey } from "../../src/gateway/trial-key.js";
import { selfBenchPlatform } from "../support/gateway-platform.js";

// How the gateway signs a trial's Amazon Bedrock calls with the org's credential: a Bedrock API
// key as a bearer at its region's endpoint, access keys and roles as the router's provider_auth.

const SECRET = "s".repeat(40);
const CREDENTIAL = "8d6b2c4e-1f3a-4b5c-9d7e-0a1b2c3d4e5f";
const MODEL = "amazon-bedrock/global.anthropic.claude-opus-5-5";

function platform(value: object) {
  return selfBenchPlatform({
    secret: SECRET,
    endpoint: (endpoint) => endpoint,
    credentials: {
      find: async (_org, id) => ({ id, kind: "amazon-bedrock", auth: "api-key" }) as CredentialInfo,
      secret: async () => ({ value: JSON.stringify(value) }),
    },
    recordUsage: () => {},
    captureError: () => {},
  });
}

const solverKey = signTrialKey(
  { orgId: 7, credentialId: CREDENTIAL, model: MODEL, tags: {}, expiresAt: Date.now() + 60_000 },
  SECRET,
);

const solverRequest = {
  apiKey: solverKey,
  model: MODEL,
  provider: "amazon-bedrock",
  organizationId: "7",
  routerId: "selfbench",
};

test("a Bedrock API key calls its own region's endpoint as a bearer", async () => {
  const bedrock = platform({ region: "eu-west-1", apiKey: "ABSKexample" });
  expect(await bedrock.resolveProviderCredential(solverRequest)).toEqual({
    apiKey: "ABSKexample",
    baseUrl: "https://bedrock-runtime.eu-west-1.amazonaws.com",
  });
  expect((await bedrock.resolveRouter({ apiKey: solverKey })).provider_auth).toBeUndefined();
});

test("Bedrock access keys sign every call as the router's AWS identity", async () => {
  const bedrock = platform({
    region: "us-west-2",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  });
  const router = await bedrock.resolveRouter({ apiKey: solverKey });
  expect(router.provider_auth).toEqual({
    "amazon-bedrock": {
      type: "aws_sigv4",
      access_key_id: "AKIAIOSFODNN7EXAMPLE",
      secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-west-2",
    },
  });
  expect(router.enabled_models).toEqual([MODEL]);
  // No bearer: the gateway signs with provider_auth instead.
  expect(await bedrock.resolveProviderCredential(solverRequest)).toBeUndefined();
});

test("the SDK refuses separate Bedrock signing identities on one trial", async () => {
  const bedrock = platform({
    region: "us-east-1",
    roleArn: "arn:aws:iam::123456789012:role/SelfBench",
    externalId: "selfbench-7",
  });
  const apiKey = signTrialKey(
    {
      orgId: 7,
      credentialId: CREDENTIAL,
      model: MODEL,
      subagent: {
        model: "amazon-bedrock/global.anthropic.claude-sonnet-5-5",
        credentialId: "1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9",
      },
      tags: {},
      expiresAt: Date.now() + 60_000,
    },
    SECRET,
  );
  await expect(bedrock.resolveRouter({ apiKey })).rejects.toMatchObject({
    status: 400,
    message: "Signed Bedrock models must share one credential.",
  });
});

test("a task's judge calls any Bedrock model with a Bedrock role", async () => {
  expect(
    judgeCredentialRefusal({ kind: "amazon-bedrock", auth: "api-key" } as CredentialInfo),
  ).toBeUndefined();
  const judgeKey = signTrialKey(
    {
      orgId: 7,
      judge: { credentialId: CREDENTIAL, provider: "amazon-bedrock" },
      tags: {},
      expiresAt: Date.now() + 60_000,
    },
    SECRET,
  );
  const bedrock = platform({
    region: "us-east-1",
    roleArn: "arn:aws:iam::123456789012:role/SelfBench",
    externalId: "selfbench-7",
  });
  const router = await bedrock.resolveRouter({ apiKey: judgeKey });
  expect(router.strict_providers).toEqual(["amazon-bedrock"]);
  expect(router.provider_auth).toEqual({
    "amazon-bedrock": {
      type: "aws_assume_role",
      role_arn: "arn:aws:iam::123456789012:role/SelfBench",
      external_id: "selfbench-7",
      region: "us-east-1",
    },
  });
});
