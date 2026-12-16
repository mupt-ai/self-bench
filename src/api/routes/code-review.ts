import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { reviewAttempt } from "../../code-review/attempt.js";
import { generateReviewCases } from "../../code-review/history/index.js";
import { reviewModel } from "../../code-review/model.js";
import { buildReviewDataset, materializeReviewSnapshot } from "../../code-review/snapshot/index.js";
import { reviewStore } from "../../code-review/store.js";
import { isPrBenchmark } from "../../db/repos.js";
import type { User } from "../../db/users.js";
import { explanationSelectionSchema } from "../../evaluation/summaries/explanation-model.js";
import { sha256 } from "../../lib/hash.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { connectedRepo } from "./connected-repo.js";
import { lookupRepo } from "./github-repos.js";
import type { PullRequestRoutesOptions } from "./pull-requests.js";

const generate = z.strictObject({
  source: z.enum(["incident", "comment", "both"]),
  pullNumbers: z.array(z.int().positive()).min(1).max(10).optional(),
});
const run = z.strictObject({
  caseId: z.string().regex(/^[a-f0-9]{64}$/),
  context: z.enum(["files", "diff", "agent", "agent-plus"]),
  reviewer: explanationSelectionSchema,
  grader: explanationSelectionSchema,
});
const active = new Set<number>();
// Assign order on receipt, before any awaits. Slow authorization or artifact
// writes must not make an older approval override a later exclusion.
let lastArrival = 0;
function arrivalMicros() {
  lastArrival = Math.max(
    lastArrival + 1,
    Math.floor((performance.timeOrigin + performance.now()) * 1000),
  );
  return lastArrival;
}

export async function codeReviewRoute(
  options: PullRequestRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match =
    /^\/api\/orgs\/([\w.-]+)\/repos\/([\w.-]+\/[\w.-]+)\/code-review(?:\/(generate|approve|reject|run|[a-f0-9]{64}\.tar\.gz))?$/.exec(
      url.pathname,
    );
  if (!match?.[1] || !match[2]) return false;
  const action = match[3];
  const deciding = action === "approve" || action === "reject";
  const post = deciding || action === "generate" || action === "run";
  if (request.method !== (post ? "POST" : "GET")) return false;
  response.setHeader("cache-control", "private, no-store");
  if (post && options.publicUrl && !trustedMutation(request, options.publicUrl, user)) {
    sendJson(response, 403, { error: "Same-origin JSON request required." });
    return true;
  }
  const arrival = arrivalMicros();
  const connected = await connectedRepo(options, user, match[1], match[2], response);
  if (!connected) return true;
  const { tenant, repo } = connected;
  if (!isPrBenchmark(repo) || options.auth.githubApiUrl !== "https://api.github.com") {
    sendJson(response, 409, { error: "Code review requires a connected GitHub.com PR benchmark." });
    return true;
  }
  const token = await options.users.gitHubToken(user.githubId);
  const fetchImpl = options.fetchImpl ?? fetch;
  const current = token && (await lookupRepo(options.auth, token, repo.fullName, fetchImpl));
  if (
    !token ||
    !current ||
    current.githubId !== repo.githubId ||
    current.fullName.toLowerCase() !== repo.fullName.toLowerCase() ||
    (current.private &&
      tenant.kind === "org" &&
      !tenant.github.some((account) =>
        current.fullName.toLowerCase().startsWith(`${account.login.toLowerCase()}/`),
      ))
  ) {
    sendJson(response, 403, { error: "The connected GitHub repository is not accessible." });
    return true;
  }
  const store = reviewStore(options.artifacts, tenant.id, repo.id);
  if (!action) {
    sendJson(response, 200, await store.results());
    return true;
  }
  if (!deciding && active.has(tenant.id)) {
    sendJson(response, 429, {
      error: "Another code review operation is running. Try again shortly.",
    });
    return true;
  }
  if (!deciding) active.add(tenant.id);
  let stage = "Invalid code review request.";
  try {
    const body = post ? JSON.parse((await readBody(request, 8192)).toString()) : undefined;
    if (action === "generate") {
      const { source, pullNumbers } = generate.parse(body);
      stage = "Could not read GitHub history. Check repository access, PR numbers and rate limits.";
      const mined = await generateReviewCases({
        repository: current.fullName,
        token,
        fetchImpl,
        source,
        ...(pullNumbers ? { pullNumbers } : {}),
        scanLimit: 10,
        limit: 10,
      });
      const cases = await Promise.all(mined.cases.map(store.saveCase));
      sendJson(response, 200, { cases, rejected: mined.rejected });
      return true;
    }
    const selection = action === "run" ? run.parse(body) : undefined;
    const decision = deciding ? run.pick({ caseId: true }).parse(body) : undefined;
    const seed = await store.readCase(selection?.caseId ?? decision?.caseId ?? action.slice(0, 64));
    if (!seed || seed.repository.toLowerCase() !== current.fullName.toLowerCase()) {
      sendJson(response, 404, { error: "Review case not found." });
      return true;
    }
    if (deciding) {
      await store.decide(seed.id, action, user.id, arrival);
      if (
        (await store.states()).get(seed.id) !== (action === "approve" ? "accepted" : "rejected")
      ) {
        sendJson(response, 409, {
          error: "A more recent decision superseded this one. Refresh the review cases.",
        });
        return true;
      }
      sendJson(response, 200, { caseId: seed.id, decision: action });
      return true;
    }
    if ((await store.states()).get(seed.id) !== "accepted") {
      sendJson(response, 409, {
        error: "Approve the candidate evidence before running or exporting this case.",
      });
      return true;
    }
    stage = "Could not reconstruct the review snapshot. Check GitHub access and snapshot limits.";
    const snapshot = await materializeReviewSnapshot(seed, { token });
    if (!selection) {
      const bytes = await buildReviewDataset(seed, snapshot);
      response.writeHead(200, {
        "content-type": "application/gzip",
        "content-disposition": `attachment; filename="${action}"`,
        "x-content-sha256": sha256(bytes),
      });
      response.end(bytes);
      return true;
    }
    const deps = options.reviewGateway;
    if (!deps) {
      sendJson(response, 409, { error: "This deployment needs a model credential vault." });
      return true;
    }
    const id = randomUUID();
    stage = "Choose supported, non-search models and workspace API keys.";
    const reviewer = await reviewModel(deps, tenant.id, selection.reviewer, id, "reviewer");
    const grader = await reviewModel(deps, tenant.id, selection.grader, id, "grader");
    const result = await reviewAttempt(
      { id, reviewer: selection.reviewer.model, grader: selection.grader.model },
      seed,
      snapshot,
      selection.context,
      reviewer,
      grader,
    );
    stage = "Unable to save review results.";
    await store.saveRun(result);
    if (result.score === null) {
      sendJson(response, 502, {
        error:
          result.failure === "grading"
            ? "Grading failed. Check the judge model and its structured response."
            : "Review failed. Check model availability, spend caps and diff size.",
        id,
      });
    } else sendJson(response, 200, result);
  } catch {
    sendJson(response, 400, { error: stage });
  } finally {
    if (!deciding) active.delete(tenant.id);
  }
  return true;
}
