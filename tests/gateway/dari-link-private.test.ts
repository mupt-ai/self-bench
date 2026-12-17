import { expect, test } from "bun:test";
import { authorizeUrl } from "@mupt-ai/dari-gateway/link/client";
import * as sdk from "@mupt-ai/dari-gateway/self_host/stub_gateway";
import { gatewayTrial } from "../../src/evaluation/trials/gateway.js";
import type { EvaluationInput } from "../../src/evaluation/types.js";
import { forwardDariJudge } from "../../src/gateway/dari-link/judge.js";
import { dariLinkConnection } from "../../src/gateway/dari-link/link.js";
import { generationDariLink } from "../../src/generation/settings/dari-link.js";
import { CLAUDE, GPT } from "../support/dari-link.js";
import { messages, responses } from "../support/gateway-trial-api.js";
import { benchmark } from "../support/link-benchmark.js";
import { callback, checkSetup, plans } from "../support/link-setup.js";
import { privateLink } from "../support/private-link.js";

const users = [
  { orgId: 1, userId: 10 },
  { orgId: 1, userId: 20 },
] as const;
const denied = "Private subscription unavailable";
const cases = [
  ["anthropic_claude_code", "claude-code", CLAUDE],
  ["openai_codex", "codex", GPT],
] as const;

test("a private grant is bound to the approving SelfBench user, subscription and issuer", async () => {
  const supported = "restrictedLinkVersion" in sdk && sdk.restrictedLinkVersion === 1;
  if (process.env.SB_FIXTURE_DOCKER === "1" && !supported) {
    throw Error("Missing restricted setup");
  }
  const redirectUri = callback("https://selfbench.test");
  const gateway = await sdk.startStubGateway({
    ...(supported && { restrictedLink: true, keepModes: ["dari"], inference: "cloud" }),
    redirectUri,
    linkPlans: [...plans],
    keys: ["openai", "anthropic"], // only as negative controls
    models: [CLAUDE, GPT],
  });
  try {
    const { clientId, clientSecret } = gateway.app;
    if (supported) {
      for (let i = 0; i < 2; i++) await checkSetup(gateway.app, gateway.baseUrl, redirectUri);
      await expect(
        checkSetup({ ...gateway.app, clientSecret: "wrong" }, gateway.baseUrl, redirectUri),
      ).rejects.toThrow();
      expect(gateway.calls).toHaveLength(0);
    }
    let outbound = 0;
    const app = {
      gatewayUrl: gateway.baseUrl,
      redirectUri,
      clientId,
      clientSecret,
      fetch: (async (input, init) => {
        outbound++;
        const req = new Request(input, init);
        if (new URL(req.url).origin !== gateway.baseUrl) throw Error("unexpected gateway");
        return fetch(req, { redirect: "error" });
      }) as typeof fetch,
    };
    if (supported) {
      await benchmark(gateway);
    }
    const broker = privateLink();
    for (const [kind, harness, model] of cases) {
      const [owner, other] = kind === "openai_codex" ? [users[0], users[1]] : [users[1], users[0]];
      const url = await broker.begin(app, owner, kind);
      const query = new URL(url).searchParams;
      expect(Object.fromEntries(query)).toMatchObject({
        scope: "route",
        keep: "dari",
        plans: kind,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge_method: "S256",
      });
      for (const key of ["key_providers", "client_secret", "allow_pooling", "code_verifier"])
        expect(query.has(key)).toBeFalse();
      const { message } = await gateway.approve(url);
      if (!message.state || !message.code) throw Error("missing approval");
      const { state, code } = message;
      const before = outbound;
      await expect(broker.finish(app, other, state, code)).rejects.toThrow(denied);
      await expect(
        broker.finish({ ...app, gatewayUrl: "https://invalid.test" }, owner, state, code),
      ).rejects.toThrow(denied);
      expect(outbound).toBe(before);
      const grant = await broker.finish(app, owner, state, code);
      const id = grant.grantId;
      const job = { ...owner, ...grant, model, harness, purpose: "trial" as const };
      const trial = {
        orgId: owner.orgId,
        credentialId: id,
        model,
        tags: { trial: "run", harness, userId: String(owner.userId) },
      };
      const access = broker.forJob(app, "run");
      const approved = outbound;
      await expect(broker.finish(app, owner, state, code)).rejects.toThrow(denied);
      await expect(broker.revoke(app, other, id)).rejects.toThrow(denied);
      broker.jobs.delete("run");
      await expect(dariLinkConnection(access, trial)).rejects.toThrow(denied);
      for (const change of [other, { orgId: 2 }, { planId: "different" }, { harness: "pi" }]) {
        broker.jobs.set("run", { ...job, ...change });
        await expect(dariLinkConnection(access, trial)).rejects.toThrow(denied);
      }
      broker.jobs.set("run", job);
      for (const change of [{ gatewayUrl: "https://invalid.test" }, { clientId: "another" }]) {
        const wrong = { ...app, ...change };
        await expect(dariLinkConnection(broker.forJob(wrong, "run"), trial)).rejects.toThrow(
          denied,
        );
        await expect(broker.revoke(wrong, owner, id)).rejects.toThrow(denied);
      }
      await expect(dariLinkConnection(access, { ...trial, model: "dari/routing" })).rejects.toThrow(
        denied,
      );
      for (const jobId of ["unknown", "run"]) {
        await expect(
          generationDariLink(broker.forJob(app, jobId), {
            ...trial,
            role: "author",
            runId: "unknown",
            reasoning: "low",
          }),
        ).rejects.toThrow(denied);
        const judge = await forwardDariJudge(
          broker.forJob(app, jobId),
          {
            orgId: 1,
            judge: { credentialId: id, provider: "dari-link" },
            expiresAt: Date.now() + 10000,
            tags: {},
          },
          new Request("https://judge.test/v1/messages", { method: "POST" }),
        );
        expect(judge.status).toBe(403);
      }
      expect(outbound).toBe(approved);
      const prior = gateway.calls.length;
      // The released SDK lacks the plan pin. A model-only response must never reach a sandbox.
      if (!supported) {
        await expect(dariLinkConnection(access, trial)).rejects.toThrow(denied);
        expect(gateway.calls).toHaveLength(prior);
        continue;
      }
      // An older gateway may ignore the requested pin. A partial or stale echo is no better.
      for (const wrong of [
        { plan_id: undefined, plan_kind: undefined },
        { plan_id: "other" },
        { plan_kind: "api_key" },
        { models: [{ model: "dari/routing", thinking: null }] },
      ]) {
        const stale = {
          ...app,
          fetch: (async (input, init) => {
            const request = new Request(input, init);
            const exchange =
              init?.body instanceof URLSearchParams && init.body.has("subject_token");
            const response = await app.fetch(request);
            if (!exchange) return response;
            return Response.json({
              ...((await response.json()) as Record<string, unknown>),
              ...wrong,
            });
          }) as typeof fetch,
        };
        await expect(dariLinkConnection(broker.forJob(stale, "run"), trial)).rejects.toThrow(
          "confirm",
        );
      }
      expect(gateway.calls).toHaveLength(prior);
      const child = await dariLinkConnection(access, trial);
      const input = {
        modelName: `dari-link/${model}`,
        credentials: { provider: "dari-link", auth: "dari-link", modelCredentialId: id },
      } as EvaluationInput;
      const env = gatewayTrial(input, harness, model, {}, child).child;
      expect(child.key).toStartWith("dlk_ct_plan~");
      expect(JSON.stringify(env)).not.toContain("dlk_rt_");
      expect(JSON.stringify(env)).not.toContain(clientSecret);
      const invoke = () =>
        harness === "codex"
          ? responses(env, model.split("/")[1] ?? "")
          : messages(env, model.split("/")[1] ?? "");
      const ok = await invoke();
      await ok.text();
      expect(ok.status).toBe(200);
      expect(gateway.calls.at(-1)?.kind).toBe(kind);
      expect(JSON.stringify(env)).not.toContain(gateway.calls.at(-1)?.token ?? "");
      broker.jobs.set("run", { ...job, ...other });
      await expect(dariLinkConnection(access, trial)).rejects.toThrow(denied);
      broker.jobs.set("run", job);
      const update = await authorizeUrl({ ...app, plans: ["api_key"], grantId: id });
      const replacement = gateway.keyIds[harness === "codex" ? 0 : 1];
      if (!replacement) throw Error("missing test key");
      const changed = await gateway.approve(`${update.url}&keep=dari`, {
        credentialIds: [replacement],
      });
      expect(changed.message.code).toBeTruthy();
      const afterEdit = await invoke();
      await afterEdit.text();
      expect(afterEdit.status).toBe(401);
      await expect(dariLinkConnection(access, trial)).rejects.toThrow();
      expect(gateway.calls).toHaveLength(prior + 1);
      await broker.revoke(app, owner, id);
      const revoked = await invoke();
      await revoked.text();
      expect(revoked.status).toBe(401);
      expect(gateway.calls).toHaveLength(prior + 1);
    }
    expect(gateway.calls.filter((call) => call.kind === "api_key")).toHaveLength(0);
  } finally {
    await gateway.stop();
  }
}, 60000);

test.skipIf(!("restrictedLinkVersion" in sdk && sdk.restrictedLinkVersion === 1))(
  "one SelfBench user can independently revoke one of four subscriptions across two gateway profiles",
  async () => {
    const g = await sdk.startStubGateway({
      ...{ restrictedLink: true, keepModes: ["dari"], inference: "cloud" },
      redirectUri: callback("https://selfbench.test"),
      linkPlans: [...plans],
      keys: ["openai", "anthropic"],
      models: [CLAUDE, GPT],
    });
    try {
      const broker = privateLink(),
        owner = users[0];
      const runs = [];
      for (const user of [1, 2] as const)
        for (const [kind, harness, model] of cases) {
          const url = await broker.begin(g.app, owner, kind);
          const opts = { user, deny: false };
          const { message } = await g.approve(url, opts);
          if (!message.state || !message.code) throw Error("missing approval");
          const grant = await broker.finish(g.app, owner, message.state, message.code);
          const trial = `${user}-${harness}`;
          broker.jobs.set(trial, { ...owner, ...grant, model, harness, purpose: "trial" });
          const issue = () =>
            dariLinkConnection(broker.forJob(g.app, trial), {
              orgId: owner.orgId,
              credentialId: grant.grantId,
              model,
              tags: { trial, harness },
            });
          const invoke = async (child: Awaited<ReturnType<typeof issue>>) => {
            const input = {
              modelName: `dari-link/${model}`,
              credentials: {
                provider: "dari-link",
                auth: "dari-link",
                modelCredentialId: grant.grantId,
              },
            } as EvaluationInput;
            const env = gatewayTrial(input, harness, model, {}, child).child;
            const name = model.split("/")[1] ?? "";
            const response = await (harness === "codex"
              ? responses(env, name)
              : messages(env, name));
            await response.text();
            return response.status;
          };
          const child = await issue();
          expect(await invoke(child)).toBe(200);
          expect(g.calls.at(-1)?.kind).toBe(kind);
          runs.push({ ...grant, invoke, issue, child, identity: g.calls.at(-1)?.token });
        }
      expect(new Set(runs.map((r) => r.planId)).size).toBe(4);
      expect(new Set(runs.map((r) => r.identity)).size).toBe(4);
      if (!("restart" in g) || typeof g.restart !== "function") throw Error("missing restart");
      await g.restart();
      const [first, ...rest] = runs;
      if (!first) throw Error("missing grant");
      await broker.revoke(g.app, owner, first.grantId);
      expect(await first.invoke(first.child)).toBe(401);
      await expect(first.issue()).rejects.toThrow(denied);
      for (const r of rest) {
        expect(await r.invoke(await r.issue())).toBe(200);
        expect(g.calls.at(-1)?.token === r.identity).toBeTrue();
      }
      expect(g.calls.some((c) => c.kind === "api_key")).toBeFalse();
    } finally {
      await g.stop();
    }
  },
  30000,
);
