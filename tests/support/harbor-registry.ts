import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { pack } from "tar-stream";

/** A registry task as Harbor publishes it: its package name, digest, and files. */
export interface PublishedTask {
  name: string;
  digest: string;
  files: Record<string, string>;
}

/** task.toml as Harbor serializes it, with its empty `env` and `mcp_servers` defaults. */
export function harborTaskToml(name: string, environment = ""): string {
  return `version = "1.0"

[task]
name = "${name}"

[metadata]
difficulty = "easy"

[verifier]
timeout_sec = 120.0

[agent]
timeout_sec = 120.0

[environment]
build_timeout_sec = 600.0
allow_internet = true
mcp_servers = []
${environment}
[verifier.env]

[solution.env]
`;
}

function computeFilesContentHash(files: Record<string, string>): string {
  const keys = Object.keys(files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const outer = createHash("sha256");
  for (const rel of keys) {
    const fileHash = createHash("sha256")
      .update(Buffer.from(files[rel] ?? "", "utf8"))
      .digest("hex");
    outer.update(`${rel}\0${fileHash}\n`);
  }
  return outer.digest("hex");
}

export function publishedTask(
  name: string,
  files: Record<string, string> = {},
  _ignoredDigest?: string,
): PublishedTask {
  const merged = {
    "task.toml": harborTaskToml(name),
    "instruction.md": "Write hello.txt.\n",
    "environment/Dockerfile": "FROM ubuntu:24.04\nWORKDIR /app\n",
    "tests/test.sh": "#!/bin/bash\ntest -f /app/hello.txt\n",
    ...files,
  };
  return {
    name,
    digest: computeFilesContentHash(merged),
    files: merged,
  };
}

async function packFiles(files: Record<string, string>): Promise<Buffer> {
  const tar = await new Promise<Buffer>((resolve, reject) => {
    const packer = pack();
    const chunks: Buffer[] = [];
    packer.on("data", (chunk: Buffer) => chunks.push(chunk));
    packer.on("error", reject);
    packer.on("end", () => resolve(Buffer.concat(chunks)));
    for (const [name, text] of Object.entries(files)) {
      const buf = Buffer.from(text, "utf8");
      packer.entry({ name, size: buf.byteLength, mode: 0o644 }, buf);
    }
    packer.finalize();
  });
  return gzipSync(tar);
}

/**
 * Fake HTTP `fetch` implementing Harbor's public Supabase REST + Storage API for tests of
 * `downloadRegistryTasks` and `freezeRegistryTasks`.
 */
export function fakeHarborRegistry(registry: Record<string, PublishedTask[]>) {
  const requests: Array<{ url: string; method: string }> = [];
  const tasksByKey = new Map<string, PublishedTask>();
  for (const list of Object.values(registry)) {
    for (const task of list) {
      tasksByKey.set(`${task.name}@sha256:${task.digest}`, task);
      tasksByKey.set(`${task.name}@latest`, task);
    }
  }

  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
    );
    const method = init?.method ?? "GET";
    requests.push({ url: url.toString(), method });

    if (url.pathname === "/rest/v1/package") {
      const name = url.searchParams.get("name")?.replace(/^eq\./, "") ?? "";
      const org = url.searchParams.get("org.name")?.replace(/^eq\./, "") ?? "";
      const bare = `${org}/${name}`;
      const matchKey = Object.keys(registry).find((k) => k === bare || k.startsWith(`${bare}@`));
      if (!matchKey) return Response.json([]);
      const list = registry[matchKey] ?? [];
      const isSingleTask = list.length === 1 && list[0]?.name === bare;
      return Response.json([{ id: bare, type: isSingleTask ? "task" : "dataset" }]);
    }

    if (url.pathname === "/rest/v1/dataset_version_tag") {
      const name = url.searchParams.get("package.name")?.replace(/^eq\./, "") ?? "";
      const org = url.searchParams.get("package.org.name")?.replace(/^eq\./, "") ?? "";
      const tag = url.searchParams.get("tag")?.replace(/^eq\./, "") ?? "latest";
      const key = `${org}/${name}@${tag}`;
      if (!registry[key] && !registry[`${org}/${name}`]) return Response.json([]);
      return Response.json([{ dataset_version: { id: registry[key] ? key : `${org}/${name}` } }]);
    }

    if (url.pathname === "/rest/v1/dataset_version") {
      const name = url.searchParams.get("package.name")?.replace(/^eq\./, "") ?? "";
      const org = url.searchParams.get("package.org.name")?.replace(/^eq\./, "") ?? "";
      const rev = url.searchParams.get("revision")?.replace(/^eq\./, "");
      const hash = url.searchParams.get("content_hash")?.replace(/^eq\./, "");
      const key = rev ? `${org}/${name}@${rev}` : `${org}/${name}@sha256:${hash}`;
      if (!registry[key]) return Response.json([]);
      return Response.json([{ id: key }]);
    }

    if (url.pathname === "/rest/v1/dataset_version_task") {
      const dvId = url.searchParams.get("dataset_version_id")?.replace(/^eq\./, "") ?? "";
      const list = registry[dvId] ?? [];
      return Response.json(
        list.map((task) => {
          const [org, name] = task.name.split("/");
          return {
            task_version: {
              content_hash: task.digest,
              package: { name, org: { name: org } },
            },
          };
        }),
      );
    }

    if (url.pathname === "/rest/v1/rpc/resolve_task_version") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        p_org: string;
        p_name: string;
        p_ref: string;
      };
      const task =
        tasksByKey.get(`${body.p_org}/${body.p_name}@${body.p_ref}`) ??
        tasksByKey.get(`${body.p_org}/${body.p_name}@latest`);
      if (!task) return Response.json(null);
      return Response.json({
        archive_path: `${task.name}/${task.digest}.tar.gz`,
        content_hash: task.digest,
      });
    }

    if (url.pathname.startsWith("/storage/v1/object/public/packages/")) {
      const rest = url.pathname.replace("/storage/v1/object/public/packages/", "");
      const match = /^([^/]+\/[^/]+)\/([a-f0-9]{64})\.tar\.gz$/.exec(rest);
      const task = match ? tasksByKey.get(`${match[1]}@sha256:${match[2]}`) : undefined;
      if (!task) return new Response("not found", { status: 404 });
      const tarGz = await packFiles(task.files);
      return new Response(new Uint8Array(tarGz), { status: 200 });
    }

    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  return { fetch: fetchFn, requests };
}
