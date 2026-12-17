import { randomUUID } from "node:crypto";
import {
  type AuthorizationResult,
  authorize,
  complete,
  DariError,
  listModels,
  refresh,
  type SubscriptionCredentials,
} from "@mupt-ai/dari-gateway/sdk";
import type { CredentialInfo } from "../../db/credentials.js";
import type { EncryptedRecordStore } from "../../db/encrypted-records.js";
import type { Member } from "../../db/member-records.js";
import type { Vault } from "../../db/vault.js";

export const plans = ["openai_codex", "anthropic_claude_code"] as const;
type Kind = (typeof plans)[number];

export function embedded(env: NodeJS.ProcessEnv) {
  return env.SELFBENCH_SUBSCRIPTIONS === "embedded";
}

export type Account = CredentialInfo & { subscription: Kind };
type Attempt = {
  id: string;
  kind: Kind;
  name: string;
  expires: number;
  next: number;
  state: string;
  interval: number;
};
const index = "subscriptions/index";
const pending = "subscriptions/pending";
const secret = (id: string) => `subscriptions/account/${id}`;
const read = async (records: EncryptedRecordStore) =>
  (await records.read<Account[]>(index)) ?? { value: [], version: 0 };
function invalid(): never {
  throw Error("Subscription unavailable");
}
function ensureNew(rows: Account[], kind: Kind, name: string) {
  if (
    rows.length >= 32 ||
    rows.some((a) => a.subscription === kind && a.name.toLowerCase() === name.toLowerCase())
  )
    invalid();
}
function valid(c: SubscriptionCredentials, kind: Kind) {
  if (
    c.provider !== kind ||
    !c.accessToken ||
    !c.refreshToken ||
    !(Date.parse(c.expiresAt) > Date.now())
  )
    invalid();
}
/** The browser gets an opaque attempt ID and SDK public authorization only. Neither the SDK
 * state nor the provider tokens are accepted from the browser or returned by list(). */
export function accounts(vault: Pick<Vault, "memberRecords">, owner: Member) {
  const lock = vault.memberRecords;
  if (!lock) invalid();
  return {
    // Discovery is independent of sign-in. An empty catalog must not lose a credential
    // or prevent its owner from disconnecting it. The SDK lists subscription models locally.
    list: () =>
      lock(owner, async (records) => {
        const { value, version } = await read(records);
        let changed = false;
        for (const account of value) {
          if (account.linkModels) continue;
          const row = await records.read<SubscriptionCredentials>(secret(account.id));
          if (!row || row.value.provider !== account.subscription) continue;
          const codex = account.subscription === "openai_codex";
          const models = await listModels(row.value).catch(() => []);
          if (!models.length) continue;
          changed = true;
          account.linkModels = {
            models: models
              .filter((id) => id.startsWith(codex ? "openai/" : "anthropic/"))
              .map((id) => ({ id, only: codex ? "codex" : "claude-code" })),
            prefixes: [],
          };
        }
        if (changed) await records.write(index, value, version);
        return value;
      }),
    async begin(kind: Kind, name: string) {
      await lock(owner, async (records) => ensureNew((await read(records)).value, kind, name));
      const { authorization, state } = await authorize(kind);
      const expires = Date.parse(authorization.expiresAt);
      const device = authorization.type === "device_code";
      if (
        !(expires > Date.now()) ||
        new URL(authorization.url).protocol !== "https:" ||
        (kind === "openai_codex" ? !device : authorization.type !== "authorization_code")
      )
        invalid();
      const id = randomUUID();
      const interval = device ? authorization.interval : 0;
      const next = Date.now() + interval * 1000;
      await lock(owner, async (records) => {
        const prior = await records.read<Attempt>(pending);
        await records.write(
          pending,
          { id, kind, name, state, expires, next, interval } satisfies Attempt,
          prior?.version ?? 0,
        );
      });
      return { attempt: id, authorization };
    },
    async cancel(id: string) {
      await lock(owner, async (records) => {
        const row = await records.read<Attempt>(pending);
        if (row?.value.id === id) await records.destroy(pending);
      });
    },
    async finish(id: string, code?: string) {
      // Hold the member lock through the exchange. A failed transaction leaves the
      // attempt intact; a storage retry uses the issued result, not the single-use code.
      let issued: AuthorizationResult | undefined;
      const finish = () =>
        lock(owner, async (records) => {
          const { value, version } = await read(records);
          // A device poll may have committed even if its HTTP response was lost.
          if (!code && value.some((a) => a.id === id && a.subscription === "openai_codex"))
            return { status: "connected" as const };
          const row = await records.read<Attempt>(pending);
          if (!row || row.value.id !== id) invalid();
          const intent = row.value;
          if (!issued && intent.expires <= Date.now()) {
            await records.destroy(pending);
            return { status: "expired" as const };
          }
          if (
            intent.kind === "openai_codex"
              ? code !== undefined
              : !code || !/^[^#\s]+#[^#\s]+$/.test(code)
          )
            invalid();
          if (intent.next > Date.now())
            return {
              status: "pending" as const,
              retryAfter: Math.ceil((intent.next - Date.now()) / 1000),
            };
          ensureNew(value, intent.kind, intent.name);
          try {
            issued ??= await complete(intent.state, code ? { code } : undefined);
          } catch (error) {
            if (
              intent.kind !== "openai_codex" ||
              !(error instanceof DariError) ||
              !["network_error", "rate_limited", "provider_error"].includes(error.code)
            )
              throw error;
            issued = {
              status: "pending",
              retryAfter: Math.max(intent.interval, error.code === "rate_limited" ? 30 : 5),
            };
          }
          const result = issued;
          if (result.status === "pending") {
            const { retryAfter } = result;
            if (!Number.isSafeInteger(retryAfter) || retryAfter < 1) invalid();
            await records.write(
              pending,
              {
                ...intent,
                state: result.state ?? intent.state,
                interval: retryAfter,
                next: Date.now() + retryAfter * 1000,
              },
              row.version,
            );
            return { status: "pending" as const, retryAfter };
          }
          const { credentials } = result;
          valid(credentials, intent.kind);
          const codex = intent.kind === "openai_codex";
          const account: Account = {
            kind: "dari-link",
            auth: codex ? "codex-login" : "claude-login",
            id,
            subscription: intent.kind,
            name: intent.name,
            createdAt: new Date().toISOString(),
          };
          await records.write(secret(account.id), credentials, 0);
          await records.write(index, [...value, account], version);
          await records.destroy(pending);
          return { status: "connected" as const };
        });
      try {
        return await finish();
      } catch (error) {
        if (!issued) throw error;
        return finish();
      }
    },
    async remove(id: string) {
      await lock(owner, async (records) => {
        const { value, version } = await read(records);
        if (!value.some((a) => a.id === id)) invalid();
        await records.destroy(secret(id));
        await records.write(
          index,
          value.filter((a) => a.id !== id),
          version,
        );
      });
    },
    // Server only. A rotated token is committed before a second reader can use it.
    current: (id: string) =>
      lock(owner, async (records) => {
        const account = (await read(records)).value.find((a) => a.id === id);
        if (!account) invalid();
        const row = await records.read<SubscriptionCredentials>(secret(id));
        if (!row || row.value.provider !== account.subscription) invalid();
        if (Date.parse(row.value.expiresAt) > Date.now() + 60000) {
          valid(row.value, account.subscription);
          return row.value;
        }
        const next = await refresh(row.value);
        valid(next, account.subscription);
        if (row.value.accountId && next.accountId !== row.value.accountId) invalid();
        if (row.value.accountEmail && next.accountEmail !== row.value.accountEmail) invalid();
        await records.write(secret(id), next, row.version);
        return next;
      }),
  };
}
