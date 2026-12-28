import React from "react";
import type { BedrockDraft } from "../../../src/db/credential-kinds";
import { InfoTooltip } from "../../shared/ui/tooltip";
import { fieldStyles, Input, Select } from "../../shared/ui/ui";

type Method = "apiKey" | "accessKeys" | "role";

/** A Bedrock credential's fields as typed, before they are its draft's value. */
type Fields = Record<
  "region" | "apiKey" | "accessKeyId" | "secretAccessKey" | "sessionToken" | "roleArn",
  string
>;

/** The draft's value for what is typed: JSON the server checks with AWS before it saves. */
export function bedrockValue(method: Method, fields: Fields): string {
  const region = fields.region.trim();
  const draft: BedrockDraft =
    method === "apiKey"
      ? { region, apiKey: fields.apiKey.trim() }
      : method === "role"
        ? { region, roleArn: fields.roleArn.trim() }
        : {
            region,
            accessKeyId: fields.accessKeyId.trim(),
            secretAccessKey: fields.secretAccessKey.trim(),
            ...(fields.sessionToken.trim() ? { sessionToken: fields.sessionToken.trim() } : {}),
          };
  const required = Object.entries(draft).filter(([name]) => name !== "sessionToken");
  return required.every(([, value]) => value) ? JSON.stringify(draft) : "";
}

const EMPTY: Fields = {
  region: "",
  apiKey: "",
  accessKeyId: "",
  secretAccessKey: "",
  sessionToken: "",
  roleArn: "",
};

/**
 * An Amazon Bedrock credential: its AWS region and one way to sign in, a Bedrock API key, an IAM
 * access key pair, or a role SelfBench assumes with the org's external ID (offered only where the
 * deployment can assume roles). `onChange` gets the draft's value, empty until it is complete.
 */
export function BedrockFields({
  externalId,
  onChange,
}: {
  /** What the role's trust policy must require; null where roles are not offered. */
  externalId: string | null;
  onChange(value: string): void;
}) {
  const [method, setMethod] = React.useState<Method>("apiKey");
  const [fields, setFields] = React.useState(EMPTY);
  const change = (next: { method?: Method; fields?: Partial<Fields> }) => {
    const nextMethod = next.method ?? method;
    const nextFields = { ...fields, ...next.fields };
    setMethod(nextMethod);
    setFields(nextFields);
    onChange(bedrockValue(nextMethod, nextFields));
  };
  const field = (
    name: keyof Fields,
    label: string,
    options: { secret?: boolean; placeholder?: string; optional?: boolean; hint?: string } = {},
  ) => (
    <label className={fieldStyles} htmlFor={`bedrock-${name}`}>
      <span className="flex items-center gap-1.5">
        {label}
        {options.hint && <InfoTooltip label={options.hint} />}
      </span>
      <Input
        id={`bedrock-${name}`}
        aria-label={label}
        required={!options.optional}
        type={options.secret ? "password" : "text"}
        autoComplete={options.secret ? "new-password" : "off"}
        maxLength={4096}
        placeholder={options.placeholder}
        value={fields[name]}
        onChange={(event) => change({ fields: { [name]: event.target.value } })}
      />
    </label>
  );
  return (
    <>
      {field("region", "AWS Region", { placeholder: "us-east-1" })}
      <label className={fieldStyles} htmlFor="bedrock-method">
        Sign In With
        <Select
          id="bedrock-method"
          value={method}
          onChange={(event) => change({ method: event.target.value as Method })}
        >
          <option value="apiKey">Bedrock API Key</option>
          <option value="accessKeys">Access Key Pair</option>
          {externalId !== null && <option value="role">IAM Role</option>}
        </Select>
      </label>
      {method === "apiKey" &&
        field("apiKey", "Bedrock API Key", { secret: true, placeholder: "ABSK…" })}
      {method === "accessKeys" && (
        <>
          {field("accessKeyId", "Access Key ID", { placeholder: "AKIA…" })}
          {field("secretAccessKey", "Secret Access Key", { secret: true })}
          {field("sessionToken", "Session Token", {
            secret: true,
            optional: true,
            hint: "Only for temporary keys, whose IDs start with ASIA.",
          })}
        </>
      )}
      {method === "role" && externalId !== null && (
        <>
          {field("roleArn", "Role ARN", {
            placeholder: "arn:aws:iam::123456789012:role/SelfBench",
            hint: `SelfBench assumes this role to call Bedrock. Its trust policy must allow this deployment's AWS account and require the external ID ${externalId}.`,
          })}
          <div className={fieldStyles}>
            <span className="flex items-center gap-1.5">
              External ID
              <InfoTooltip label="Set by SelfBench for this workspace. Require it in the role's trust policy." />
            </span>
            <code className="font-mono text-sm">{externalId}</code>
          </div>
        </>
      )}
    </>
  );
}
