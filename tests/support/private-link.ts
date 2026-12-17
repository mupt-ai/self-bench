// Synthetic contract only. No environment loader, production route or workspace credential.
import {
  authorizeUrl,
  exchange,
  LinkError,
  type LinkGrant,
  type LinkTokenSet,
} from "@mupt-ai/dari-gateway/link/client";
import { createLink, type LinkConnectionSecret } from "@mupt-ai/dari-gateway/link/connection";
import type { DariLinkApp, DariLinkGrants } from "../../src/gateway/dari-link/link.js";

type Subscription = "anthropic_claude_code" | "openai_codex";
type Actor = { orgId: number; userId: number };
type App = DariLinkApp & { redirectUri: string };
type Binding = Actor & {
  gatewayUrl: string;
  clientId: string;
  redirectUri: string;
  kind: Subscription;
};
type Job = Actor & {
  grantId: string;
  planId: string;
  model: string;
  harness: string;
  purpose: "trial" | "generation" | "judge";
};
function deny(): never {
  throw new LinkError("private_grant_denied", "Private subscription unavailable", 403);
}

function check(binding: Binding, actor: Actor | undefined, app: App) {
  if (
    !actor ||
    actor.userId !== binding.userId ||
    actor.orgId !== binding.orgId ||
    app.gatewayUrl !== binding.gatewayUrl ||
    app.clientId !== binding.clientId ||
    app.redirectUri !== binding.redirectUri
  )
    deny();
}

function subscriptionPlan(grant: LinkGrant, kind: Subscription) {
  const [plan] = grant.plans;
  if (kind !== "anthropic_claude_code" && kind !== "openai_codex") deny();
  const claude = kind === "anthropic_claude_code";
  if (
    grant.scope !== "route" ||
    grant.state !== "ready" ||
    grant.plans.length !== 1 ||
    !plan?.id ||
    plan.kind !== kind ||
    plan.state !== "ready" ||
    plan.device ||
    plan.kept_by !== "dari" ||
    plan.client !== (claude ? "claude_code" : null) ||
    plan.model_prefix ||
    !plan.models.length
  )
    deny();
  const prefix = claude ? "dari/model/anthropic/" : "dari/model/openai/";
  if (
    !plan.models.every((m) => m.id.startsWith(prefix)) ||
    (claude
      ? grant.models.length !== 0
      : !grant.models.length || !grant.models.every((m) => plan.models.some((p) => p.id === m.id)))
  )
    deny();
  return plan;
}

// Stand-ins for one-shot server state and an encrypted per-user store. The trusted job
// is loaded by id, not taken from the caller's trial tags or browser payload.
export function privateLink() {
  const pending = new Map<string, Binding & { verifier: string; expires: number }>();
  const grants = new Map<string, Binding & { secret: LinkConnectionSecret; planId: string }>();
  const jobs = new Map<string, Job>();
  function lookup(app: App, actor: Actor | undefined, id: string) {
    const saved = grants.get(id);
    if (!saved) deny();
    check(saved, actor, app);
    return saved;
  }
  return {
    jobs,
    async begin(app: App, actor: Actor, kind: Subscription) {
      if (kind !== "openai_codex" && kind !== "anthropic_claude_code") deny();
      const { url, codeVerifier, state } = await authorizeUrl({
        ...app,
        plans: [kind],
        responseMode: "web_message",
      });
      const target = new URL(url);
      target.searchParams.set("keep", "dari");
      pending.set(state, {
        ...actor,
        gatewayUrl: app.gatewayUrl,
        clientId: app.clientId,
        redirectUri: app.redirectUri,
        kind,
        verifier: codeVerifier,
        expires: Date.now() + 300000,
      });
      return target.toString();
    },
    async finish(app: App, actor: Actor, state: string, code: string) {
      const intent = pending.get(state);
      if (!intent || intent.expires < Date.now()) deny();
      check(intent, actor, app);
      pending.delete(state);
      const token: LinkTokenSet = await exchange({
        ...app,
        code,
        codeVerifier: intent.verifier,
        fetch: ((input, init) =>
          (app.fetch ?? fetch)(input, { ...init, redirect: "error" })) as typeof fetch,
      });
      const { grantId, plans, models, refreshToken } = token;
      if (
        token.credentials !== undefined ||
        !refreshToken.startsWith("dlk_rt_") ||
        !grantId ||
        grants.has(grantId)
      )
        deny();
      const plan = subscriptionPlan(token, intent.kind);
      const secret = { refreshToken, grant: { grantId, plans, models } };
      grants.set(grantId, {
        ...actor,
        clientId: app.clientId,
        gatewayUrl: app.gatewayUrl,
        redirectUri: app.redirectUri,
        kind: intent.kind,
        secret,
        planId: plan.id,
      });
      return { grantId, planId: plan.id };
    },
    catalog(app: App, actor: Actor, id: string) {
      // Publish only the grant metadata in the fixture vault, never the actual refresh token.
      const { secret } = lookup(app, actor, id);
      return JSON.stringify({ grant: secret.grant, refreshToken: "dlk_rt_fixture_metadata_only" });
    },
    async revoke(app: App, actor: Actor, id: string) {
      const record = lookup(app, actor, id);
      grants.delete(id);
      await createLink(app).revoke(record.secret);
    },
    forJob(app: App, jobId: string): DariLinkGrants {
      return async (orgId, id) => {
        const job = jobs.get(jobId);
        if (job?.purpose !== "trial" || job.orgId !== orgId || job.grantId !== id) deny();
        const saved = lookup(app, job, id);
        if (
          saved.planId !== job.planId ||
          job.harness !== (saved.kind === "anthropic_claude_code" ? "claude-code" : "codex")
        )
          deny();
        const connection = await createLink(app).connection({
          async load() {
            if (jobs.get(jobId) !== job || lookup(app, job, id) !== saved) deny();
            return saved.secret;
          },
          async update() {
            deny();
          },
        });
        return {
          ...connection,
          forward: async () => deny(),
          async child(request) {
            if (
              request.tags?.trial !== jobId ||
              request.tags.harness !== job.harness ||
              request.models.length !== 1 ||
              request.models[0]?.model !== job.model
            )
              deny();
            const live = await connection.grant();
            const plan = subscriptionPlan(live, saved.kind);
            const model = `dari/model/${job.model}`;
            if (
              live.grantId !== id ||
              plan.id !== job.planId ||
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
              echo.thinking !== (request.models[0]?.thinking ?? null)
            )
              deny();
            return child;
          },
        };
      };
    },
  };
}
