import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";
import { z } from "zod";
import { docsPaths, docsScript, safeDocsPath } from "../../contracts/docs-checks.js";
import { MAX_ENVIRONMENT_SCRIPT_BYTES } from "../../contracts/variants.js";
import { isGitHubRepo } from "../../db/repos.js";
import type { User } from "../../db/users.js";
import { sha256 } from "../../lib/hash.js";
import { apiHeaders } from "../../third_party/github/oauth.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import { connectedRepo } from "./connected-repo.js";
import { lookupRepo } from "./github-repos.js";
import type { PullRequestRoutesOptions } from "./pull-requests.js";

const selection = z.strictObject({
  paths: z.string().max(5000),
  pr: z.int().positive().optional(),
});
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const tree = z.object({
  truncated: z.literal(false),
  tree: z.array(z.object({ path: z.string(), mode: z.string(), sha, size: z.number().optional() })),
});

/** A deterministic, data-only archive. Neither file names nor file contents become shell code. */
async function snapshot(label: string, files: Map<string, Buffer>) {
  const archive = pack();
  const chunks: Buffer[] = [];
  archive.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) =>
    archive.on("end", resolve).on("error", reject),
  );
  for (const [name, data] of files) archive.entry({ name, mtime: new Date(0), mode: 0o644 }, data);
  archive.finalize();
  await done;
  const data = gzipSync(Buffer.concat(chunks)).toString("base64");
  const script = docsScript(data);
  if (script.length > MAX_ENVIRONMENT_SCRIPT_BYTES)
    throw new Error("The docs exceed the 64 KB build limit. Select fewer files.");
  return { name: `${label} ${sha256(script).slice(0, 10)}`, archive: data };
}

/** Load complete snapshots, not just the diff: a consumer workspace has no source checkout. */
export async function docsSnapshots(
  read: (path: string) => Promise<unknown>,
  branch: string,
  paths: string[],
  pr?: number,
) {
  const cache = new Map<string, Buffer>();
  async function files(ref: string) {
    const parsed = tree.safeParse(await read(`git/trees/${encodeURIComponent(ref)}?recursive=1`));
    if (!parsed.success) throw new Error("GitHub did not return a complete repository tree.");
    const entries = parsed.data.tree.filter(
      (entry) =>
        paths.some((path) => entry.path === path || entry.path.startsWith(`${path}/`)) &&
        entry.mode !== "040000",
    );
    if (entries.length > 64 || entries.reduce((sum, f) => sum + (f.size ?? 0), 0) > 1024 * 1024)
      throw new Error("Select at most 64 docs files totaling 1 MB or less.");
    const result = new Map<string, Buffer>();
    for (const entry of entries) {
      if (
        !safeDocsPath(entry.path) ||
        !/^100(644|755)$/.test(entry.mode) ||
        entry.size === undefined
      )
        throw new Error(`Unsupported documentation path: ${entry.path}`);
      let bytes = cache.get(entry.sha);
      if (!bytes) {
        const blob = z
          .object({ encoding: z.literal("base64"), content: z.string() })
          .parse(await read(`git/blobs/${entry.sha}`));
        bytes = Buffer.from(blob.content, "base64");
        if (bytes.length !== entry.size)
          throw new Error("GitHub returned incomplete file content.");
        cache.set(entry.sha, bytes);
      }
      result.set(entry.path, bytes);
    }
    return result;
  }
  if (!pr) {
    const current = await files(branch);
    if (!current.size) throw new Error("No files match the documentation paths.");
    return [await snapshot("With Docs", current)];
  }
  const side = z.object({ sha });
  const { base, head } = z.object({ base: side, head: side }).parse(await read(`pulls/${pr}`));
  const { merge_base_commit } = z
    .object({ merge_base_commit: side })
    .parse(await read(`compare/${base.sha}...${head.sha}?per_page=1`));
  const before = await snapshot(`PR ${pr} Before`, await files(merge_base_commit.sha));
  const after = await snapshot(`PR ${pr} After`, await files(head.sha));
  if (before.archive === after.archive)
    throw new Error("This PR does not change the selected docs.");
  return [before, after];
}

export async function docsSnapshotsRoute(
  options: PullRequestRoutesOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  user: User,
) {
  const match = /^\/api\/orgs\/([\w.-]+)\/repos\/([\w.-]+\/[\w.-]+)\/docs-snapshots$/.exec(
    url.pathname,
  );
  if (request.method !== "POST" || !match?.[1] || !match[2]) return false;
  if (user.apiKey || (options.publicUrl && !trustedMutation(request, options.publicUrl, user))) {
    sendJson(response, 403, { error: "Sign in to read documentation from GitHub." });
    return true;
  }
  const connected = await connectedRepo(options, user, match[1], match[2], response);
  if (!connected) return true;
  const { repo, tenant } = connected;
  if (!isGitHubRepo(repo) || !repo.docsCheck) {
    sendJson(response, 409, { error: "Connect the repository to Docs Checks first." });
    return true;
  }
  const token = await options.users.gitHubToken(user.githubId);
  const fetchImpl = options.fetchImpl ?? fetch;
  const current = token && (await lookupRepo(options.auth, token, repo.fullName, fetchImpl));
  if (
    !token ||
    !current ||
    current.githubId !== repo.githubId ||
    (current.private &&
      tenant.kind === "org" &&
      !tenant.github.some((account) =>
        current.fullName.toLowerCase().startsWith(`${account.login.toLowerCase()}/`),
      ))
  ) {
    sendJson(response, 403, { error: "The connected repository is not accessible." });
    return true;
  }
  try {
    const { paths, pr } = selection.parse(
      JSON.parse((await readBody(request, 16 * 1024)).toString("utf8")),
    );
    const read = async (path: string) => {
      const res = await fetchImpl(
        `${options.auth.githubApiUrl}/repos/${current.fullName}/${path}`,
        {
          headers: apiHeaders(token),
          redirect: "error",
        },
      );
      if (!res.ok)
        throw new Error(
          `GitHub could not read the docs (${res.status}). Check the paths, PR number and repository access.`,
        );
      return res.json();
    };
    const snapshots = await docsSnapshots(read, current.defaultBranch, docsPaths(paths), pr);
    response.setHeader("cache-control", "no-store");
    sendJson(response, 200, { snapshots, repo: current.fullName });
  } catch (error) {
    sendJson(response, 400, {
      error:
        error instanceof Error && !(error instanceof z.ZodError || error instanceof SyntaxError)
          ? error.message
          : "Invalid documentation selection or GitHub response.",
    });
  }
  return true;
}
