import { lstat, mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "smol-toml";
import { AGENT_MINUTES } from "../../contracts/agent-limit.js";
import { registryReference } from "../../contracts/harbor-registry.js";
import { isRecord } from "../../lib/util.js";
import { type ResourceRequest, requestedResources } from "../../sandbox/resources.js";
import { extractTarGz } from "../../sandbox/task-env/tar-transfer.js";
import { type JudgeNeeds, judgeNeeds } from "./host-variables.js";
import { assertHostSafePublishedTask, UnsafeHarborTaskError } from "./task-safety.js";

/** One downloaded registry task: its package name, content digest, and directory. */
export interface RegistryTask {
  readonly name: string;
  readonly digest: string;
  readonly directory: string;
}

const DEFAULT_SUPABASE_URL = "https://ofhuhcpkvzjlejydnvyd.supabase.co";
const DEFAULT_PUBLISHABLE_KEY = "sb_publishable_Z-vuQbpvpG-PStjbh4yE0Q_e-d3MTIH";
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const DOWNLOAD_CONCURRENCY = 8;

interface PackageRef {
  readonly org: string;
  readonly name: string;
  readonly ref: string;
}

function parsePackageRef(reference: string): PackageRef {
  const canonical = registryReference(reference);
  const at = canonical.indexOf("@");
  const bare = at >= 0 ? canonical.slice(0, at) : canonical;
  const ref = at >= 0 ? canonical.slice(at + 1) : "latest";
  const slash = bare.indexOf("/");
  if (slash <= 0 || slash === bare.length - 1) {
    throw new Error(`Invalid registry package reference: ${reference}`);
  }
  return { org: bare.slice(0, slash), name: bare.slice(slash + 1), ref: ref || "latest" };
}

/**
 * Downloads every task `reference` names (one task, or a dataset's tasks) under `root` directly
 * from Harbor's public Supabase registry API and object storage (no Python/Harbor CLI needed).
 */
export async function downloadRegistryTasks(
  reference: string,
  root: string,
  options: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
): Promise<RegistryTask[]> {
  const call = options.fetch ?? fetch;
  const env = options.env ?? process.env;
  const base = (env.HARBOR_SUPABASE_URL ?? DEFAULT_SUPABASE_URL).replace(/\/+$/, "");
  const apiKey = env.HARBOR_SUPABASE_PUBLISHABLE_KEY ?? DEFAULT_PUBLISHABLE_KEY;
  if (!base.startsWith("https://")) throw new Error("Harbor's registry URL must use HTTPS");
  const headers = { apikey: apiKey, accept: "application/json" };
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);

  const parsed = parsePackageRef(reference);
  const pkgQuery = new URLSearchParams({
    select: "id,type,name,org:org_id!inner(name)",
    name: `eq.${parsed.name}`,
    "org.name": `eq.${parsed.org}`,
    visibility: "eq.public",
    limit: "1",
  });
  const pkgResp = await call(`${base}/rest/v1/package?${pkgQuery}`, { headers, signal });
  if (!pkgResp.ok) throw new Error(`Harbor registry lookup failed (${pkgResp.status})`);
  const pkgRows = (await pkgResp.json()) as Array<{ id?: string; type?: string }>;
  const pkg = pkgRows[0];
  if (!pkg?.type) throw new Error(`${reference} was not found in Harbor's public registry`);

  const taskRefs: PackageRef[] = [];
  if (pkg.type === "task") {
    taskRefs.push(parsed);
  } else if (pkg.type === "dataset") {
    const versionId = await resolveDatasetVersionId(base, headers, parsed, signal, call);
    const edges = await fetchDatasetTasks(base, headers, versionId, signal, call);
    for (const edge of edges) {
      if (!edge.task_version?.package?.org?.name || !edge.task_version.package.name) {
        throw new Error(`${reference} includes unavailable tasks`);
      }
      taskRefs.push({
        org: edge.task_version.package.org.name,
        name: edge.task_version.package.name,
        ref: `sha256:${edge.task_version.content_hash}`,
      });
    }
  } else {
    throw new Error(`Unsupported Harbor registry package type '${pkg.type}' for ${reference}`);
  }

  if (taskRefs.length === 0) throw new Error(`${reference} has no tasks`);

  const packagesDir = join(root, "packages");
  await mkdir(packagesDir, { recursive: true });
  const results: RegistryTask[] = [];
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < taskRefs.length) {
      const idx = cursor;
      cursor += 1;
      const item = taskRefs[idx];
      if (!item) continue;
      const resolved = await resolveTaskVersion(base, headers, item, signal, call);
      const hash = resolved.content_hash.replace(/^sha256:/, "").toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(hash)) {
        throw new Error(
          `${reference} returned an unexpected task digest: ${resolved.content_hash}`,
        );
      }
      const targetDir = join(packagesDir, item.org, item.name, hash);
      const archiveUrl = `${base}/storage/v1/object/public/packages/${resolved.archive_path.replace(/^\/+/, "")}`;
      const archiveResp = await call(archiveUrl, { headers: { apikey: apiKey }, signal });
      if (!archiveResp.ok) {
        throw new Error(
          `Failed to download task archive ${item.org}/${item.name} (${archiveResp.status})`,
        );
      }
      const buffer = Buffer.from(await archiveResp.arrayBuffer());
      await extractTarGz(buffer, targetDir);
      results.push({
        name: `${item.org}/${item.name}`,
        digest: `sha256:${hash}`,
        directory: targetDir,
      });
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, taskRefs.length) }, () => worker()),
  );
  return results.sort((left, right) => left.name.localeCompare(right.name));
}

async function resolveDatasetVersionId(
  base: string,
  headers: Record<string, string>,
  ref: PackageRef,
  signal: AbortSignal,
  call: typeof fetch,
): Promise<string> {
  if (ref.ref.startsWith("sha256:")) {
    const hash = ref.ref.slice(7);
    const q = new URLSearchParams({
      select: "id,package:package_id!inner(name,type,org:org_id!inner(name))",
      content_hash: `eq.${hash}`,
      "package.name": `eq.${ref.name}`,
      "package.type": "eq.dataset",
      "package.org.name": `eq.${ref.org}`,
      limit: "1",
    });
    const resp = await call(`${base}/rest/v1/dataset_version?${q}`, { headers, signal });
    if (!resp.ok) throw new Error(`Dataset version lookup failed (${resp.status})`);
    const rows = (await resp.json()) as Array<{ id?: string }>;
    if (!rows[0]?.id)
      throw new Error(`Dataset digest '${ref.ref}' not found for ${ref.org}/${ref.name}`);
    return rows[0].id;
  }
  if (/^\d+$/.test(ref.ref)) {
    const q = new URLSearchParams({
      select: "id,package:package_id!inner(name,type,org:org_id!inner(name))",
      revision: `eq.${ref.ref}`,
      "package.name": `eq.${ref.name}`,
      "package.type": "eq.dataset",
      "package.org.name": `eq.${ref.org}`,
      limit: "1",
    });
    const resp = await call(`${base}/rest/v1/dataset_version?${q}`, { headers, signal });
    if (!resp.ok) throw new Error(`Dataset revision lookup failed (${resp.status})`);
    const rows = (await resp.json()) as Array<{ id?: string }>;
    if (!rows[0]?.id)
      throw new Error(`Dataset revision ${ref.ref} not found for ${ref.org}/${ref.name}`);
    return rows[0].id;
  }
  const q = new URLSearchParams({
    select:
      "dataset_version:dataset_version_id(id),package:package_id!inner(name,type,org:org_id!inner(name))",
    tag: `eq.${ref.ref}`,
    "package.name": `eq.${ref.name}`,
    "package.type": "eq.dataset",
    "package.org.name": `eq.${ref.org}`,
    limit: "1",
  });
  const resp = await call(`${base}/rest/v1/dataset_version_tag?${q}`, { headers, signal });
  if (!resp.ok) throw new Error(`Dataset tag lookup failed (${resp.status})`);
  const rows = (await resp.json()) as Array<{ dataset_version?: { id?: string } }>;
  const id = rows[0]?.dataset_version?.id;
  if (!id) throw new Error(`Dataset tag '${ref.ref}' not found for ${ref.org}/${ref.name}`);
  return id;
}

interface DatasetTaskEdge {
  task_version?: {
    content_hash: string;
    package?: { name?: string; org?: { name?: string } };
  } | null;
}

async function fetchDatasetTasks(
  base: string,
  headers: Record<string, string>,
  datasetVersionId: string,
  signal: AbortSignal,
  call: typeof fetch,
): Promise<DatasetTaskEdge[]> {
  const all: DatasetTaskEdge[] = [];
  const pageSize = 1000;
  for (let start = 0; ; start += pageSize) {
    const q = new URLSearchParams({
      select:
        "task_version_id,task_version:task_version_id(content_hash,package:package_id(name,org:org_id(name)))",
      dataset_version_id: `eq.${datasetVersionId}`,
      order: "task_version_id.asc",
    });
    const resp = await call(`${base}/rest/v1/dataset_version_task?${q}`, {
      headers: { ...headers, range: `${start}-${start + pageSize - 1}` },
      signal,
    });
    if (!resp.ok) throw new Error(`Dataset task listing failed (${resp.status})`);
    const page = (await resp.json()) as DatasetTaskEdge[];
    all.push(...page);
    if (page.length < pageSize) return all;
  }
}

async function resolveTaskVersion(
  base: string,
  headers: Record<string, string>,
  ref: PackageRef,
  signal: AbortSignal,
  call: typeof fetch,
): Promise<{ archive_path: string; content_hash: string }> {
  const resp = await call(`${base}/rest/v1/rpc/resolve_task_version`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ p_org: ref.org, p_name: ref.name, p_ref: ref.ref }),
    signal,
  });
  if (!resp.ok) {
    throw new Error(
      `Task resolution failed for ${ref.org}/${ref.name}@${ref.ref} (${resp.status})`,
    );
  }
  const row = (await resp.json()) as { archive_path?: string; content_hash?: string } | null;
  if (!row?.archive_path || !row.content_hash) {
    throw new Error(`Task version not found: ${ref.org}/${ref.name}@${ref.ref}`);
  }
  return { archive_path: row.archive_path, content_hash: row.content_hash };
}

/** Harbor's own defaults for a task that leaves a limit out (harbor/models/task/config.py). */
const HARBOR_DEFAULT_SECONDS = { build: 600, verifier: 600 } as const;

/**
 * Checks a downloaded registry task as published and changes nothing in it: its files are regular
 * files, and nothing in it reaches the host (assertHostSafePublishedTask, against `harborEnv`).
 * Returns the most minutes a trial of it can take by its own limits (build, agent, and verifier),
 * and the judge variables it needs (an LLM judge's key).
 */
export async function checkRegistryTask(
  directory: string,
  harborEnv: NodeJS.ProcessEnv,
): Promise<{ minutes: number; judge: JudgeNeeds; resources: ResourceRequest }> {
  await assertRegularTree(directory);
  await assertHostSafePublishedTask(directory, harborEnv);
  const config = parse(await readFile(join(directory, "task.toml"), "utf8"));
  const seconds = (section: unknown, key: string, fallback: number) => {
    const value = isRecord(section) ? section[key] : undefined;
    return typeof value === "number" && value > 0 ? value : fallback;
  };
  const total =
    seconds(config.environment, "build_timeout_sec", HARBOR_DEFAULT_SECONDS.build) +
    seconds(config.agent, "timeout_sec", AGENT_MINUTES.default * 60) +
    seconds(config.verifier, "timeout_sec", HARBOR_DEFAULT_SECONDS.verifier);
  return {
    minutes: Math.ceil(total / 60),
    judge: judgeNeeds(config),
    resources: requestedResources(config),
  };
}

async function assertRegularTree(root: string): Promise<void> {
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    const stats = await lstat(path);
    if (!stats.isFile() && !stats.isDirectory()) {
      throw new UnsafeHarborTaskError("task contains a symlink or unsupported file");
    }
  }
}
