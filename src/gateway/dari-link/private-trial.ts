import { createLink } from "@mupt-ai/dari-gateway/link/connection";
import type { EvaluationInput } from "../../contracts/evaluation.js";
import type { Vault } from "../../db/vault.js";
import type { DariLinkGrants } from "./link.js";
import { checkSetup, deny, privateApp, subscriptionPlan } from "./private-app.js";
import { subscriptions } from "./private-store.js";

// Called only after validating the workflow input against the immutable saved batch.
export async function privateTrial(
  vault: Partial<Pick<Vault, "records" | "scopeOrg" | "isMember">>,
  env: NodeJS.ProcessEnv,
  input: EvaluationInput,
  orgId: number,
  harness?: string,
) {
  const credentials = input.credentials;
  const userId = credentials?.subscriptionUserId;
  const app = privateApp(env);
  if (
    !app ||
    !userId ||
    !vault.records ||
    credentials.auth !== "dari-link" ||
    credentials.provider !== "dari-link" ||
    input.subagent ||
    input.condition?.contract
  )
    deny();
  const id = credentials.modelCredentialId;
  const store = subscriptions(vault.records, { orgId, userId }, app);
  const load = async () => {
    if (!(await vault.isMember?.(orgId, userId)) || (await vault.scopeOrg?.(input)) !== orgId)
      deny();
    return store.account(id);
  };
  const saved = await load();
  const expected = saved.kind === "openai_codex" ? "codex" : "claude-code";
  if (
    input.harnesses.length !== 1 ||
    input.harnesses[0] !== expected ||
    (harness !== undefined && harness !== expected)
  )
    deny();
  const grants: DariLinkGrants = async (org, credentialId) => {
    if (org !== orgId || credentialId !== id || harness !== expected) deny();
    await load();
    await checkSetup(app, app.gatewayUrl, app.redirectUri);
    const link = createLink({
      ...app,
      fetch: (async (target, init) => {
        // A pre-pin SDK must not exchange a model-only token, even with a newer server.
        const form = init?.body;
        if (
          form instanceof URLSearchParams &&
          form.has("subject_token") &&
          (form.get("plan_id") !== saved.planId || form.get("plan_kind") !== saved.kind)
        )
          deny();
        if (new URL(target instanceof Request ? target.url : target).origin !== app.gatewayUrl)
          deny();
        await load();
        return fetch(target, { ...init, redirect: "error" });
      }) as typeof fetch,
    });
    const connection = await link.connection({
      async load() {
        return (await load()).secret;
      },
      async update() {
        deny();
      },
    });
    return {
      ...connection,
      async forward() {
        return deny();
      },
      async child(request) {
        const item = request.models[0];
        if (
          !item ||
          request.models.length !== 1 ||
          `dari-link/${item.model}` !== input.modelName ||
          request.tags?.harness !== harness ||
          request.tags.run !== input.id
        )
          deny();
        const live = await connection.grant();
        const plan = subscriptionPlan(live, saved.kind);
        const model = `dari/model/${item.model}`;
        if (
          live.grantId !== saved.secret.grant.grantId ||
          plan.id !== saved.planId ||
          !plan.models.some((m) => m.id === model) ||
          (saved.kind === "openai_codex" && !live.models.some((m) => m.id === model))
        )
          deny();
        const pin = { ...request, planId: plan.id, planKind: saved.kind, expiresIn: 120 };
        const child = await connection.child(pin);
        const [echo] = child.models;
        if (
          !child.accessToken.startsWith("dlk_ct_plan~") ||
          !("planId" in child) ||
          child.planId !== pin.planId ||
          !("planKind" in child) ||
          child.planKind !== pin.planKind ||
          child.models.length !== 1 ||
          echo?.model !== model ||
          echo.thinking !== (item.thinking ?? null)
        )
          deny();
        await load();
        return child;
      },
    };
  };
  return { grants, info: { id, kind: "dari-link" as const, auth: "dari-link" as const } };
}
