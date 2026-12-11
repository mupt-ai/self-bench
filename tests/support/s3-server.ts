import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

interface StoredObject {
  readonly body: Buffer;
  readonly contentType: string;
  readonly metadata: Record<string, string>;
  readonly etag: string;
  readonly lastModified: Date;
}

export interface FakeS3Server {
  readonly url: string;
  close(): Promise<void>;
}

/**
 * Minimal in-process path-style S3 HTTP server for exercising the real AWS SDK client and
 * presigned URLs over loopback without external services or test-only SDK mocks.
 */
export async function startFakeS3Server(
  options: { readonly pageSize?: number } = {},
): Promise<FakeS3Server> {
  const pageSize = options.pageSize ?? 1000;
  const objects = new Map<string, StoredObject>();

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
    const parts = url.pathname.replace(/^\/+/, "").split("/");
    const bucket = decodeURIComponent(parts[0] ?? "");
    const key = parts.slice(1).map(decodeURIComponent).join("/");
    const fullKey = `${bucket}/${key}`;

    if (request.method === "GET" && !key && url.searchParams.get("list-type") === "2") {
      sendList(response, objects, bucket, url.searchParams, pageSize);
      return;
    }
    if (request.method === "PUT" && key) {
      await handlePut(request, response, objects, fullKey);
      return;
    }
    if (request.method === "HEAD" && key) {
      handleGetOrHead(request, response, objects.get(fullKey), true);
      return;
    }
    if (request.method === "GET" && key) {
      handleGetOrHead(request, response, objects.get(fullKey), false);
      return;
    }
    if (request.method === "DELETE" && key) {
      objects.delete(fullKey);
      response.writeHead(204).end();
      return;
    }
    sendXmlError(response, 404, "NoSuchKey", "The specified key does not exist.");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fake S3 failed to bind");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

async function handlePut(
  request: IncomingMessage,
  response: ServerResponse,
  objects: Map<string, StoredObject>,
  fullKey: string,
): Promise<void> {
  if (request.headers["if-none-match"] === "*" && objects.has(fullKey)) {
    for await (const _ of request) {
      // Drain the PUT payload so the keep-alive HTTP/1.1 framing stays intact.
    }
    sendXmlError(response, 412, "PreconditionFailed", "At least one precondition failed.");
    return;
  }
  const copySource = request.headers["x-amz-copy-source"];
  if (typeof copySource === "string") {
    const sourceKey = copySource.replace(/^\/+/, "").split("/").map(decodeURIComponent).join("/");
    const existing = objects.get(sourceKey);
    if (!existing) {
      sendXmlError(response, 404, "NoSuchKey", "Copy source not found.");
      return;
    }
    const copied: StoredObject = { ...existing, lastModified: new Date() };
    objects.set(fullKey, copied);
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<CopyObjectResult><ETag>${copied.etag}</ETag><LastModified>${copied.lastModified.toISOString()}</LastModified></CopyObjectResult>`;
    response.writeHead(200, { "content-type": "application/xml" }).end(xml);
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const body = Buffer.concat(chunks);
  const metadata: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (name.startsWith("x-amz-meta-") && typeof value === "string") {
      metadata[name.slice("x-amz-meta-".length)] = value;
    }
  }
  const etag = `"${createHash("md5").update(body).digest("hex")}"`;
  objects.set(fullKey, {
    body,
    contentType: String(request.headers["content-type"] ?? "application/octet-stream"),
    metadata,
    etag,
    lastModified: new Date(),
  });
  response.writeHead(200, { etag }).end();
}

function handleGetOrHead(
  request: IncomingMessage,
  response: ServerResponse,
  entry: StoredObject | undefined,
  headOnly: boolean,
): void {
  if (!entry) {
    if (headOnly) response.writeHead(404).end();
    else sendXmlError(response, 404, "NoSuchKey", "The specified key does not exist.");
    return;
  }
  const metaHeaders = Object.fromEntries(
    Object.entries(entry.metadata).map(([k, v]) => [`x-amz-meta-${k}`, v]),
  );
  const rangeHeader = typeof request.headers.range === "string" ? request.headers.range : undefined;
  let slice = entry.body;
  let status = 200;
  if (!headOnly && rangeHeader) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
    const start = match?.[1] ? Number(match[1]) : 0;
    const end = match?.[2]
      ? Math.min(Number(match[2]), entry.body.byteLength - 1)
      : entry.body.byteLength - 1;
    if (!match || start >= entry.body.byteLength || start > end) {
      sendXmlError(response, 416, "InvalidRange", "The requested range is not satisfiable.");
      return;
    }
    slice = entry.body.subarray(start, end + 1);
    status = 206;
  }
  response.writeHead(status, {
    "content-type": entry.contentType,
    "content-length": String(slice.byteLength),
    etag: entry.etag,
    "last-modified": entry.lastModified.toUTCString(),
    ...metaHeaders,
  });
  response.end(headOnly ? undefined : slice);
}

function sendList(
  response: ServerResponse,
  objects: Map<string, StoredObject>,
  bucket: string,
  params: URLSearchParams,
  pageSize: number,
): void {
  const prefix = params.get("prefix") ?? "";
  const delimiter = params.get("delimiter") ?? "";
  const cursor = Number(params.get("continuation-token") ?? "0");
  const bucketPrefix = `${bucket}/`;
  const matching = [...objects.entries()]
    .filter(([k]) => k.startsWith(bucketPrefix))
    .map(([k, entry]) => ({ key: k.slice(bucketPrefix.length), entry }))
    .filter(({ key }) => key.startsWith(prefix))
    .sort((a, b) => a.key.localeCompare(b.key));

  const items: Array<
    { kind: "object"; key: string; entry: StoredObject } | { kind: "prefix"; value: string }
  > = [];
  const seenPrefixes = new Set<string>();
  for (const row of matching) {
    const rest = row.key.slice(prefix.length);
    const slash = delimiter ? rest.indexOf(delimiter) : -1;
    if (slash >= 0) {
      const common = prefix + rest.slice(0, slash + delimiter.length);
      if (!seenPrefixes.has(common)) {
        seenPrefixes.add(common);
        items.push({ kind: "prefix", value: common });
      }
    } else {
      items.push({ kind: "object", key: row.key, entry: row.entry });
    }
  }

  const page = items.slice(cursor, cursor + pageSize);
  const next = cursor + pageSize < items.length ? String(cursor + pageSize) : undefined;
  const contents = page
    .filter((item): item is Extract<typeof item, { kind: "object" }> => item.kind === "object")
    .map(
      ({ key, entry }) =>
        `<Contents><Key>${xmlEscape(key)}</Key><LastModified>${entry.lastModified.toISOString()}</LastModified><Size>${entry.body.byteLength}</Size></Contents>`,
    )
    .join("");
  const prefixes = page
    .filter((item): item is Extract<typeof item, { kind: "prefix" }> => item.kind === "prefix")
    .map(({ value }) => `<CommonPrefixes><Prefix>${xmlEscape(value)}</Prefix></CommonPrefixes>`)
    .join("");
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<ListBucketResult><Name>${xmlEscape(bucket)}</Name><Prefix>${xmlEscape(prefix)}</Prefix>` +
    `<IsTruncated>${next ? "true" : "false"}</IsTruncated>` +
    `${next ? `<NextContinuationToken>${xmlEscape(next)}</NextContinuationToken>` : ""}` +
    `${contents}${prefixes}</ListBucketResult>`;
  response.writeHead(200, { "content-type": "application/xml" }).end(xml);
}

function sendXmlError(response: ServerResponse, status: number, code: string, message: string) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${xmlEscape(code)}</Code><Message>${xmlEscape(message)}</Message></Error>`;
  response.writeHead(status, { "content-type": "application/xml" }).end(xml);
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
