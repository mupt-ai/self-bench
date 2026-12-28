import { requestJson } from "../../shared/api/client";

export type ApiKeyScope = "read" | "write";

/** A key as the server lists it; the secret only ever appears in the creation response. */
export interface ApiKey {
  id: number;
  name: string;
  prefix: string;
  scope: ApiKeyScope;
  /** Whether the key may run its owner's My Subscriptions accounts. */
  subscriptions?: true;
  createdAt: string;
  lastUsedAt?: string;
}

export interface CreatedApiKey {
  key: ApiKey;
  secret: string;
}

const root = "/api/api-keys";

/** The user's keys, and whether this deployment lets a new key run My Subscriptions. */
export function fetchApiKeys(): Promise<{ keys: ApiKey[]; subscriptions?: boolean }> {
  return requestJson<{ keys: ApiKey[]; subscriptions?: boolean }>(root);
}

export function createApiKey(input: {
  name: string;
  scope: ApiKeyScope;
  subscriptions: boolean;
}): Promise<CreatedApiKey> {
  return requestJson<CreatedApiKey>(root, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

export async function revokeApiKey(id: number): Promise<void> {
  await requestJson<{ ok: true }>(`${root}/${id}`, { method: "DELETE" });
}

export const scopeLabels: Record<ApiKeyScope, string> = {
  read: "Read Only",
  write: "Read & Write",
};
