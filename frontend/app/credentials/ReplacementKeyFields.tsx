import type { CredentialInfo } from "../../../src/db/credentials";
import { fieldStyles, Input } from "../../shared/ui/ui";
import { BedrockFields } from "./BedrockFields";

export function ReplacementKeyFields({
  credential,
  tokenId,
  onTokenId,
  replace,
  value,
  externalId,
  onReplace,
  onChange,
}: {
  credential: CredentialInfo;
  tokenId: string;
  onTokenId(value: string): void;
  replace: boolean;
  value: string;
  externalId: string | null;
  onReplace(value: boolean): void;
  onChange(value: string): void;
}) {
  if (credential.auth !== "api-key" || credential.kind === "dari-link") return null;
  return (
    <>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={replace}
          onChange={(event) => {
            onReplace(event.target.checked);
            onChange("");
          }}
        />
        Update API Key
      </label>
      {replace && credential.kind === "modal" && (
        <label className={fieldStyles} htmlFor="replacement-token-id">
          Modal Token ID
          <Input
            id="replacement-token-id"
            required
            autoComplete="off"
            maxLength={4096}
            value={tokenId}
            onChange={(event) => onTokenId(event.target.value)}
          />
        </label>
      )}
      {replace &&
        (credential.kind === "amazon-bedrock" ? (
          <BedrockFields externalId={externalId} onChange={onChange} />
        ) : (
          <label className={fieldStyles} htmlFor="replacement-api-key">
            New API Key
            <Input
              id="replacement-api-key"
              type="password"
              autoComplete="new-password"
              required
              maxLength={24000}
              value={value}
              onChange={(event) => onChange(event.target.value)}
            />
          </label>
        ))}
    </>
  );
}
