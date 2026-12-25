import { randomUUID } from "node:crypto";
import {
  type AuthorizationResult,
  authorize,
  complete,
  DariError,
  listModels,
  readUsage,
  refresh,
  type SubscriptionCredentials,
} from "@mupt-ai/dari-gateway/sdk";
import type { CredentialInfo } from "../../db/credentials.js";
import type { EncryptedRecordStore } from "../../db/encrypted-records.js";
import type { Member } from "../../db/member-records.js";
import type { Vault } from "../../db/vault.js";
import type { AccountLimits } from "./limits.js";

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
  leasedUntil?: number;
};
/** Models a plan still serves though the SDK's list has retired them. */
const stillServed: Record<Kind, readonly string[]> = {
  openai_codex: [],
  anthropic_claude_code: ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5"],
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
async function erase(records: EncryptedRecordStore, id: string, required: boolean) {
  const { value, version } = await read(records);
  if (!value.some((a) => a.id === id)) {
    if (required) invalid();
    return;
  }
  await records.destroy(secret(id));
  await records.write(
    index,
    value.filter((a) => a.id !== id),
    version,
  );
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
  // Server only. A rotated token is committed before a second reader can use it.
  const current = (id: string) =>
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
    });
  return {
    // Discovery is independent of sign-in. An empty catalog must not lose a credential
    // or prevent its owner from disconnecting it. The SDK lists subscription models locally.
    list: () =>
      lock(owner, async (records) => {
        const { value, version } = await read(records);
        let changed = false;
        for (const account of value) {
          const row = await records.read<SubscriptionCredentials>(secret(account.id));
          if (!row || row.value.provider !== account.subscription) continue;
          const codex = account.subscription === "openai_codex";
          // The SDK's list changes with its releases: add what it newly offers, and keep what
          // the account already had, which the SDK may since have retired.
          const known = account.linkModels?.models ?? [];
          const listed = await listModels(row.value).catch(() => []);
          if (!listed.length) continue;
          const added = [...listed, ...stillServed[account.subscription]]
            .filter((id) => id.startsWith(codex ? "openai/" : "anthropic/"))
            .filter((id) => !known.some((model) => model.id === id))
            .map((id) => ({ id, only: codex ? "codex" : "claude-code" }) as const);
          if (!added.length) continue;
          changed = true;
          account.linkModels = { models: [...known, ...added], prefixes: [] };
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
        ensureNew((await read(records)).value, kind, name);
        const prior = await records.read<Attempt>(pending);
        if ((prior?.value.leasedUntil ?? 0) > Date.now()) invalid();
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
        if (row?.value.id === id) return records.destroy(pending);
        // Approval may have committed just before Cancel reached the server.
        await erase(records, id, false);
      });
    },
    async finish(id: string, code?: string) {
      // Claim only this version of the attempt. Never hold a member lock across
      // an approval request; abandoned claims expire after a worker crash.
      const claim = await lock(owner, async (records) => {
        const { value } = await read(records);
        if (!code && value.some((a) => a.id === id && a.subscription === "openai_codex"))
          return { status: "connected" as const };
        const row = await records.read<Attempt>(pending);
        if (!row || row.value.id !== id) invalid();
        const intent = row.value;
        const device = intent.kind === "openai_codex";
        if (device ? code !== undefined : !code || !/^[^#\s]+#[^#\s]+$/.test(code)) invalid();
        const now = Date.now();
        if ((intent.leasedUntil ?? 0) > now) {
          if (!device) invalid();
          return { status: "pending" as const, retryAfter: intent.interval };
        }
        // Never redeem a possibly consumed code twice, even after a crash.
        // The pinned SDK bounds OAuth requests to 30s each (at most two for
        // Codex); after twice that total budget require a fresh authorization.
        if (intent.leasedUntil || intent.expires <= now) {
          await records.destroy(pending);
          return { status: "expired" as const };
        }
        if (intent.next > now)
          return { status: "pending" as const, retryAfter: Math.ceil((intent.next - now) / 1000) };
        ensureNew(value, intent.kind, intent.name);
        await records.write(pending, { ...intent, leasedUntil: now + 120000 }, row.version);
        return { status: "claimed" as const, intent, version: row.version + 1 };
      });
      if (claim.status !== "claimed") return claim;
      const { intent } = claim;
      let result: AuthorizationResult;
      try {
        result = await complete(intent.state, code ? { code } : undefined);
      } catch (error) {
        if (
          intent.kind !== "openai_codex" ||
          !(error instanceof DariError) ||
          !["network_error", "rate_limited", "provider_error"].includes(error.code)
        ) {
          await lock(owner, async (records) => {
            const row = await records.read<Attempt>(pending);
            if (row?.value.id === id && row.version === claim.version)
              await records.write(pending, { ...intent, leasedUntil: 0 }, row.version);
          });
          throw error;
        }
        result = {
          status: "pending",
          retryAfter: Math.max(intent.interval, error.code === "rate_limited" ? 30 : 5),
        };
      }
      // Retry storage, never the single-use provider exchange. Cancellation,
      // replacement and membership changes invalidate an outstanding claim.
      const save = () =>
        lock(owner, async (records) => {
          const { value, version } = await read(records);
          if (value.some((a) => a.id === id)) return { status: "connected" as const };
          const row = await records.read<Attempt>(pending);
          if (!row || row.value.id !== id || row.version !== claim.version) invalid();
          if (result.status === "pending") {
            const { retryAfter } = result;
            if (!Number.isSafeInteger(retryAfter) || retryAfter < 1) invalid();
            await records.write(
              pending,
              {
                ...intent,
                leasedUntil: 0,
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
        return await save();
      } catch {
        return save();
      }
    },
    remove: (id: string) => lock(owner, (records) => erase(records, id, true)),
    current,
    /** Each account's usage as its provider reports it now; one that can't be read says why. */
    limits: async (): Promise<AccountLimits[]> => {
      const rows = await lock(owner, async (records) => (await read(records)).value);
      return Promise.all(
        rows.map(async ({ id, name, subscription }) => {
          const account = { id, name, subscription };
          try {
            const usage = await readUsage({ ...(await current(id)), id });
            const limits = (usage?.windows ?? []).map(({ until, ...window }) => ({
              ...window,
              resetsAt: until,
            }));
            return { ...account, limits };
          } catch (error) {
            console.error(
              "subscription limits read failed",
              error instanceof Error && error.message,
            );
            const expired = error instanceof DariError && error.code === "reauthorization_required";
            return {
              ...account,
              limits: [],
              error: expired
                ? "Sign-in expired. Disconnect this account and connect it again."
                : "Could not read this account's limits. Try again in a minute.",
            };
          }
        }),
      );
    },
  };
}
