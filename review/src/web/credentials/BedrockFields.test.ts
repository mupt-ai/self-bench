import { expect, test } from "bun:test";
import { bedrockValue } from "./BedrockFields";

const fields = {
  region: " us-east-1 ",
  apiKey: "ABSKexample",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "secret",
  sessionToken: "",
  roleArn: "arn:aws:iam::123456789012:role/SelfBench",
};

test("a Bedrock credential's value carries only the chosen way to sign in, once it is complete", () => {
  expect(JSON.parse(bedrockValue("apiKey", fields))).toEqual({
    region: "us-east-1",
    apiKey: "ABSKexample",
  });
  // A session token is sent only when given; the role's external ID is the server's to set.
  expect(JSON.parse(bedrockValue("accessKeys", fields))).toEqual({
    region: "us-east-1",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "secret",
  });
  expect(JSON.parse(bedrockValue("role", fields))).toEqual({
    region: "us-east-1",
    roleArn: "arn:aws:iam::123456789012:role/SelfBench",
  });
  // Empty until every required field is filled, which keeps Save disabled.
  expect(bedrockValue("apiKey", { ...fields, region: "" })).toBe("");
  expect(bedrockValue("accessKeys", { ...fields, secretAccessKey: " " })).toBe("");
});
