import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { managedOffer } from "../../contracts/config/managed.js";
import { HOSTED_EXECUTION_BACKENDS } from "../../contracts/config/providers.js";
import { legacyDocsScript, MAX_DOC_ARCHIVE_BASE64 } from "../../contracts/docs-checks.js";
import { MAX_VARIANT_LABEL_LENGTH } from "../../contracts/variants.js";
import { taskState } from "../../db/task-record.js";
import type { User } from "../../db/users.js";
import { runBatchSchema } from "../../evaluation/batches/create.js";
import { offeredSandboxes } from "../../sandbox/local-docker.js";
import { approvedTasks } from "../docs-checks.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { buildEnvironment } from "./build-environment.js";
import { connectedRepo } from "./connected-repo.js";
import { environmentTasks } from "./environment-items.js";
import type { RevisionRouteOptions } from "./task-feedback.js";

const tasks = runBatchSchema.shape.tasks.unwrap();
const selection = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("plan"),
    sandbox: runBatchSchema.shape.sandbox.optional(),
    sandboxCredentialId: runBatchSchema.shape.sandboxCredentialId.optional(),
  }),
  z.strictObject({
    action: z.literal("prepare"),
    tasks,
    generation: z.record(z.string(), z.unknown()),
    snapshot: z.strictObject({
      name: z.string().min(1).max(MAX_VARIANT_LABEL_LENGTH),
      archive: z.base64().min(1).max(MAX_DOC_ARCHIVE_BASE64),
      archiveSha256: z.string().regex(/^[a-f0-9]{64}$/),
      fileCount: z.int().nonnegative(),
    }),
  }),
  z.strictObject({
    action: z.literal("status"),
    tasks,
    id: z.int().positive(),
    retryGeneration: z.record(z.string(), z.unknown()).optional(),
  }),
]);

/** Freeze the approved cohort, then build or reuse each selected snapshot. Only a reused build may be retried once by the caller. */
export async function docsComparisonRoute(
  options: RevisionRouteOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match = /^\/api\/orgs\/([\w.-]+)\/repos\/(evals\/[\w.-]+)\/docs-comparison$/.exec(
    url.pathname,
  );
  if (!match?.[1] || !match[2] || !["GET", "POST"].includes(request.method ?? "")) return false;
  const reply = (status: number, body: object) => {
    sendJson(response, status, body);
    return true;
  };
  if (
    request.method === "POST" &&
    options.publicUrl &&
    !trustedMutation(request, options.publicUrl, user)
  )
    return reply(403, { error: "Same-origin JSON request required" });
  const connected = await connectedRepo(options, user, match[1], match[2], response);
  if (!connected) return true;
  const { repo } = connected;
  if (repo.kind !== "eval")
    return reply(409, { error: "Documentation comparisons require an eval dataset." });
  let input: z.infer<typeof selection>;
  try {
    input = selection.parse(
      request.method === "GET"
        ? { ...Object.fromEntries(url.searchParams), action: "plan" }
        : JSON.parse((await readBody(request, MAX_DOC_ARCHIVE_BASE64 + 1024 * 1024)).toString()),
    );
  } catch {
    return reply(400, { error: "Invalid documentation comparison." });
  }
  response.setHeader("cache-control", "no-store");
  const parents = await options.tasks.listForRepo(repo.id);
  if (input.action === "plan") {
    const tasks = approvedTasks(parents.map((task) => ({ ...task, state: taskState(task) })));
    if (!tasks.length) return reply(409, { error: "Approve a docs task first." });
    const sandbox =
      input.sandbox ??
      (managedOffer().sandbox ? "managed" : offeredSandboxes(HOSTED_EXECUTION_BACKENDS)[0]);
    if (!sandbox) return reply(400, { error: "Choose a sandbox with --sandbox." });
    const sandboxCredentialId =
      input.sandboxCredentialId ??
      (sandbox === "docker"
        ? "local-docker"
        : sandbox === "managed"
          ? "managed-sandbox"
          : undefined);
    if (!sandboxCredentialId)
      return reply(400, { error: "Choose a sandbox credential with --sandbox-credential." });
    const sandboxImage =
      sandbox === "vercel"
        ? options.config.execution.kind === "vercel"
          ? options.config.execution.image
          : process.env.SELFBENCH_VERCEL_IMAGE?.trim()
        : undefined;
    return reply(200, { tasks, sandbox, sandboxCredentialId, sandboxImage });
  }
  const store = options.tasks.variants;
  const existing = async () => {
    if (input.action === "status") return store.findEnvironment(repo.id, input.id);
    const { name, archive, archiveSha256 } = input.snapshot;
    const legacy = legacyDocsScript(archive);
    return (await store.listEnvironments(repo.id)).find(
      (item) =>
        item.name === name &&
        (item.docsSnapshot?.sha256 === archiveSha256 ||
          (legacy !== undefined && item.script === legacy)),
    );
  };
  const environment = await existing();
  if (environment) {
    const variants = environmentTasks(environment, await store.listForRepo(repo.id), parents);
    const builds = input.tasks.map((parent) =>
      variants.find(({ task }) => task.runId === parent.runId && task.taskId === parent.taskId),
    );
    const failed = builds.findIndex(
      (build) => !build || !["accepted", "in_progress"].includes(build.state),
    );
    if (failed < 0) {
      const ready = builds.every((build) => build?.state === "accepted");
      const canRetry =
        !ready && (input.action === "prepare" || input.retryGeneration !== undefined);
      return reply(200, { id: environment.id, ready, ...(canRetry ? { canRetry: true } : {}) });
    }
    if (input.action === "status" && !input.retryGeneration)
      return reply(409, {
        error:
          builds[failed]?.reasonSummary ||
          `Could not build ${environment.name}. Review the task and retry.`,
      });
  }
  if (input.action === "status" && !environment)
    return reply(404, { error: "Environment not found." });
  const payload =
    input.action === "prepare"
      ? {
          name: input.snapshot.name,
          archive: input.snapshot.archive,
          archiveSha256: input.snapshot.archiveSha256,
          generation: input.generation,
        }
      : { generation: input.retryGeneration };
  const result = await buildEnvironment(
    options,
    { ...connected, user },
    payload,
    !environment,
    environment,
  );
  if (!("environment" in result.body)) return reply(result.status, result.body);
  return reply(202, { id: (result.body.environment as { id: number }).id, ready: false });
}
