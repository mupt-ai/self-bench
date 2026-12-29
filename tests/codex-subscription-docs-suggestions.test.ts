import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { docsSuggestionsRoute } from "../src/api/routes/docs-suggestions.js";
import type { PullRequestRoutesOptions } from "../src/api/routes/pull-requests.js";
import { loadConfig } from "../src/contracts/config/index.js";
import { docsSuggestionJobPath } from "../src/contracts/docs-suggestions.js";
import { createRepoStore } from "../src/db/repos.js";
import { orgMembers, repos as reposTable } from "../src/db/schema.js";
import { createTaskStore } from "../src/db/tasks.js";
import { createUserStore } from "../src/db/users.js";
import { createVault } from "../src/db/vault.js";
import { selfBenchGateway } from "../src/gateway/serve.js";
import { suggestInSandbox } from "../src/generation/suggestions/sandbox.js";
import { readJob } from "../src/generation/suggestions/store.js";
import { evaluationEnv, evaluationServer } from "./support/evaluation-fixture.js";
import { responsesStream } from "./support/gateway-upstream.js";
import { accessToken, connect, providers } from "./support/private-accounts.js";
import { testAuthConfig } from "./support/site-fixture.js";
import { testKey } from "./support/test-key.js";

const SECRET = "x".repeat(48);
const subEnv = { ...evaluationEnv, SELFBENCH_SUBSCRIPTIONS: "embedded" };

test("docs suggestions use private Codex subscriptions via gateway and deny cross-user retry or generate", async () => {
  const prevEnv = { ...process.env };
  Object.assign(process.env, subEnv);
  const site = await evaluationServer(undefined, {}, subEnv);
  const vault = createVault(site.db, subEnv.SELFBENCH_EVAL_CREDENTIAL_KEY);
  const serve = selfBenchGateway(site.db, vault, SECRET, subEnv);
  const server = createServer(
    (req, res) => void serve(req, new URL(req.url ?? "/", "http://127.0.0.1"), res),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("No gateway address");
  const gwOrigin = `http://127.0.0.1:${addr.port}`;
  const script = providers([site.origin, gwOrigin], () => responsesStream("gpt-6.2-sol"));
  try {
    const { db, user, outsider } = site;
    const orgId = site.repo.orgId;
    await db
      .insert(orgMembers)
      .values({ orgId, userId: outsider.id, role: "admin", source: "invite" });
    await db.update(reposTable).set({ docsCheck: true }).where(eq(reposTable.id, site.repo.id));
    const codex = await connect(site, script.replies, "openai_codex", "DocsCodex");
    const e2b = await vault.credentials.create(
      orgId,
      { name: "E2B", kind: "e2b", auth: "api-key", value: testKey("e2b") },
      {},
    );
    const publicUrl = "https://app.example.org";
    const id = crypto.randomUUID();
    const key = { orgId, repoId: site.repo.id, id };
    const options = {
      publicUrl,
      users: createUserStore(db, { secret: testAuthConfig.sessionSecret }),
      repos: createRepoStore(db),
      tasks: createTaskStore(db),
      vault,
      config: loadConfig({}),
      auth: { githubApiUrl: "https://api.github.com" },
      artifacts: site.artifacts,
      suggestions: { start: async () => {}, list: async () => [id], startTask: async () => {} },
    } as unknown as PullRequestRoutesOptions;
    const post = async (caller: typeof user, path: string, payload: unknown) => {
      const body = JSON.stringify(payload);
      let status = 0;
      await docsSuggestionsRoute(
        options,
        Object.assign(Readable.from([body]), {
          method: "POST",
          headers: {
            origin: publicUrl,
            "content-type": "application/json",
            "content-length": String(body.length),
          },
        }) as unknown as IncomingMessage,
        new URL(path, publicUrl),
        {
          setHeader: () => {},
          writeHead: (code: number) => {
            status = code;
          },
          end: () => {},
        } as unknown as ServerResponse,
        caller,
      );
      return status;
    };

    const createPath = `/api/orgs/avyay/repos/${site.repo.fullName}/docs-suggestions`;
    expect(
      await post(user, createPath, {
        id,
        paths: "docs",
        fileCount: 1,
        archive: "YQ==",
        generation: {
          authorModel: "openai/gpt-6.2-sol",
          verifierModel: "openai/gpt-6.2-sol",
          reasoning: "high",
          modelAccess: "credential",
          modelCredentialId: codex.id,
          sandbox: "e2b",
          sandboxCredentialId: e2b.id,
          harborEnvironment: "e2b",
          harborCredentialId: e2b.id,
        },
      }),
    ).toBe(202);

    const { job, version } = await readJob(vault.records, key);
    expect(job.generation.subscriptionUserId).toBe(user.id);
    await vault.records.write(docsSuggestionJobPath(key), { ...job, status: "reading" }, version);
    let capturedKey = "";
    const out = await suggestInSandbox(
      {
        run: async (req) => {
          capturedKey = req.secrets?.TRIAL_KEY ?? "";
          expect(capturedKey).toStartWith("sbk_");
          expect(capturedKey).not.toContain(accessToken("DocsCodex"));
          const res = await fetch(req.environment?.URL ?? "", {
            method: "POST",
            headers: {
              authorization: `Bearer ${capturedKey}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: req.environment?.MODEL,
              messages: [{ role: "user", content: "hi" }],
              stream: false,
            }),
          });
          expect(res.status).toBe(200);
          return {
            sandboxId: "sb-1",
            exitCode: 0,
            stdout: "",
            stderr: "",
            outputs: {
              "/work/ideas.json": Buffer.from(
                JSON.stringify({
                  suggestions: [{ title: "Use SDK", description: "Call it.", difficulty: "easy" }],
                  coverage: { files: 1, skipped: 0, sampled: 0, batches: 1 },
                }),
              ),
            },
          };
        },
      },
      { url: gwOrigin, secret: SECRET },
      job,
      "YQ==",
      AbortSignal.timeout(10_000),
    );
    expect(out.suggestions).toHaveLength(1);
    expect(script.calls.at(-1)?.authorization).toBe(`Bearer ${accessToken("DocsCodex")}`);

    await vault.records.write(
      docsSuggestionJobPath(key),
      { ...job, status: "failed" },
      version + 1,
    );
    expect(
      await post(outsider, `${createPath}/${id}`, { action: "retry", version: version + 2 }),
    ).toBe(403);
    const late = await fetch(`${gwOrigin}/gateway/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${capturedKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "dari/model/openai/gpt-6.2-sol",
        messages: [{ role: "user", content: "late" }],
      }),
    });
    expect(late.status).toBe(403);
    await vault.records.write(
      docsSuggestionJobPath(key),
      {
        ...job,
        status: "ready",
        suggestions: [{ title: "Use SDK", description: "Call it.", difficulty: "easy" }],
      },
      version + 2,
    );
    expect(
      await post(outsider, `${createPath}/${id}`, {
        action: "generate",
        version: version + 3,
        suggestions: [{ title: "Use SDK", description: "Call it.", difficulty: "easy" }],
        pick: [1],
      }),
    ).toBe(403);
  } finally {
    script.restore();
    server.closeAllConnections();
    server.close();
    await site.close();
    process.env = prevEnv;
  }
}, 20_000);
