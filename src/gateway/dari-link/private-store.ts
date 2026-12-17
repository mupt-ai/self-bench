import { randomUUID } from "node:crypto";
import { createAuthorization, exchange } from "@mupt-ai/dari-gateway/link/client";
import { createLink, type LinkConnectionSecret } from "@mupt-ai/dari-gateway/link/connection";
import type { CredentialInfo } from "../../db/credentials.js";
import type { EncryptedRecordStore } from "../../db/encrypted-records.js";
import { linkModelsOf } from "./connection.js";
import {
  binding,
  checkSetup,
  deny,
  type Kind,
  matches,
  type PrivateApp,
  subscriptionPlan,
} from "./private-app.js";
export type Actor = { orgId: number; userId: number };
type Intent = ReturnType<typeof binding> & {
  kind: Kind;
  name: string;
  state: string;
  verifier: string;
  expires: number;
};
type Account = Pick<Intent, "kind" | "name" | "clientId" | "gatewayUrl" | "redirectUri"> & {
  id: string;
  createdAt: string;
  planId: string;
  secret: LinkConnectionSecret;
  revoking?: boolean;
};
type State = { accounts: Account[]; intent?: Intent };
export function subscriptions(records: EncryptedRecordStore, actor: Actor, app: PrivateApp) {
  const path = `private-subscriptions/${actor.orgId}/${actor.userId}`;
  const read = async () =>
    (await records.read<State>(path)) ?? { value: { accounts: [] } as State, version: 0 };
  // SDK calls carry confidential client or grant material. Never follow redirects.
  const client = {
    ...app,
    fetch: ((target, init) => {
      if (new URL(target instanceof Request ? target.url : target).origin !== app.gatewayUrl)
        deny();
      return fetch(target, { ...init, redirect: "error" });
    }) as typeof fetch,
  };
  const check = () => checkSetup(app, app.gatewayUrl, app.redirectUri);
  async function account(id: string) {
    const row = (await read()).value.accounts.find((a) => a.id === id);
    if (!row || row.revoking || !matches(app, row)) deny();
    return row;
  }
  async function list() {
    return (await read()).value.accounts
      .filter((a) => matches(app, a))
      .map((a): CredentialInfo => {
        const models = linkModelsOf(JSON.stringify(a.secret));
        if (!models) deny();
        const only = a.kind === "openai_codex" ? "codex" : "claude-code";
        return {
          id: a.id,
          name: a.name,
          createdAt: a.createdAt,
          kind: "dari-link",
          auth: "dari-link",
          subscription: a.kind,
          ...(a.revoking
            ? { revoking: true }
            : { linkModels: { models: models.models.map((m) => ({ ...m, only })), prefixes: [] } }),
        };
      });
  }
  return {
    list,
    account,
    async begin(kind: Kind, name: string) {
      await check();
      const { value, version } = await read();
      if (
        value.accounts.length >= 32 ||
        value.accounts.some((a) => a.kind === kind && a.name.toLowerCase() === name.toLowerCase())
      )
        deny();
      const { state, codeChallenge, codeVerifier } = await createAuthorization();
      await records.write(
        path,
        {
          ...value,
          intent: {
            ...binding(app),
            kind,
            name,
            state,
            verifier: codeVerifier,
            expires: Date.now() + 300000,
          },
        },
        version,
      );
      return {
        ...binding(app),
        plans: [kind],
        keep: "dari" as const,
        inference: "cloud" as const,
        state,
        codeChallenge,
      };
    },
    async finish(state: string, code: string) {
      const {
        value: { accounts, intent },
        version,
      } = await read();
      if (
        !intent ||
        state !== intent.state ||
        intent.expires <= Date.now() ||
        !matches(app, intent)
      )
        deny();
      // Compare-and-swap consumes the PKCE intent before redeeming the code, even across API replicas.
      await records.write(path, { accounts }, version);
      await check();
      const token = await exchange({
        ...client,
        code,
        codeVerifier: intent.verifier,
      });
      const { grantId, plans, models, refreshToken } = token;
      if (
        !grantId ||
        !refreshToken.startsWith("dlk_rt_") ||
        accounts.some((a) => a.secret.grant.grantId === grantId)
      )
        deny();
      const secret = { grant: { grantId, plans, models }, refreshToken };
      try {
        if (token.credentials !== undefined) deny();
        const plan = subscriptionPlan(token, intent.kind);
        if (accounts.some((a) => matches(app, a) && a.planId === plan.id)) deny();
        const row: Account = {
          ...binding(app),
          name: intent.name,
          kind: intent.kind,
          createdAt: new Date().toISOString(),
          id: randomUUID(),
          planId: plan.id,
          secret,
        };
        await records.write(path, { accounts: [...accounts, row] }, version + 1);
      } catch (error) {
        await createLink(client)
          .revoke(secret)
          .catch(() => undefined);
        throw error;
      }
    },
    async revoke(id: string) {
      const { value, version } = await read();
      const row = value.accounts.find((a) => a.id === id);
      if (!row || !matches(app, row)) deny();
      // Even if the issuer is temporarily down, block dispatch and retain enough to retry revocation.
      row.revoking = true;
      await records.write(path, value, version);
      await check();
      await createLink(client).revoke(row.secret);
      const latest = await read();
      await records.write(
        path,
        { ...latest.value, accounts: latest.value.accounts.filter((a) => a.id !== id) },
        latest.version,
      );
    },
  };
}
