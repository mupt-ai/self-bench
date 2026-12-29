import { coverageSchema, docsSuggestions } from "../../contracts/docs-suggestions.js";
import { GATEWAY_PATH } from "../../gateway/connection.js";
import { MANAGED_MODEL_CREDENTIAL, signTrialKey } from "../../gateway/trial-key.js";
import type { SandboxCallback, SandboxExecutor } from "../../sandbox/contracts.js";
import { readAsset } from "../pipeline/helpers.js";
import type { Job } from "./store.js";

export function docsSuggestionGateway(
  api: SandboxCallback,
  job: Pick<Job, "id" | "runId" | "generation">,
) {
  const { settings, routes, ownerId: orgId, repoId, subscriptionUserId } = job.generation;
  const author = routes?.author;
  const credentialId =
    settings.modelAccess === "managed" ? MANAGED_MODEL_CREDENTIAL : settings.modelCredentialId;
  if (!author || !credentialId) throw new Error("Model not available");
  const codex = subscriptionUserId !== undefined && author.provider === "openai-codex";
  if (subscriptionUserId !== undefined && !codex) throw new Error("Model not available");
  const model = codex ? author.model : `${author.provider}/${author.model}`;
  const key = signTrialKey(
    {
      orgId,
      credentialId,
      model,
      ...(codex
        ? {
            generation: {
              userId: subscriptionUserId,
              runId: job.runId,
              stage: "docs-suggestions" as const,
              docsJob: { repoId, id: job.id },
            },
          }
        : {}),
      expiresAt: Date.now() + 11 * 60000,
      tags: { run: job.runId, docsModel: settings.authorModel },
    },
    api.secret,
  );
  return {
    url: `${api.url.replace(/\/+$/, "")}${GATEWAY_PATH}/v1/chat/completions`,
    model: `dari/model/${model}`,
    key,
  };
}

export async function suggestInSandbox(
  executor: Pick<SandboxExecutor, "run">,
  api: SandboxCallback,
  job: Pick<Job, "id" | "repo" | "runId" | "generation" | "fileCount">,
  archive: string,
  signal: AbortSignal,
) {
  const gateway = docsSuggestionGateway(api, job);
  const result = await executor.run(
    {
      runId: job.runId,
      stage: "docs-suggestions",
      command: ["node", "/work/suggest.mjs"],
      files: [
        {
          path: "/work/suggest.mjs",
          contents: await readAsset("dist/sandbox-suggestions.bundle.js"),
        },
        { path: "/work/docs.tar.gz", contents: Buffer.from(archive, "base64") },
      ],
      environment: {
        URL: gateway.url,
        MODEL: gateway.model,
        REPO: job.repo,
      },
      secrets: { TRIAL_KEY: gateway.key },
      outputPaths: ["/work/ideas.json"],
      timeoutMs: 10 * 60000,
    },
    { signal },
  );
  const bytes = result.outputs["/work/ideas.json"];
  if (result.exitCode !== 0 || !bytes || bytes.length > 64000)
    throw new Error("Suggestion sandbox failed");
  const output = docsSuggestions
    .extend({ coverage: coverageSchema })
    .parse(JSON.parse(Buffer.from(bytes).toString()));
  if (output.coverage.files !== job.fileCount) throw new Error("Incomplete docs selection");
  return output;
}
