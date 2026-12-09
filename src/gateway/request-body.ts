import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createZstdDecompress,
} from "node:zlib";

/** The gateway's own limits (dari-gateway's ingress/json.js), so this refuses nothing it serves. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_ENCODING_LAYERS = 3;

/** A request body this side can't read, refused rather than passed on unread. */
export class UnreadableBodyError extends Error {
  constructor(
    message: string,
    readonly status: 413 | 415,
  ) {
    super(message);
    this.name = "UnreadableBodyError";
  }
}

/**
 * A call's body as plain bytes, whatever `Content-Encoding` it came in: Codex and Pi compress
 * theirs with zstd. The gateway would decode it anyway; reading it here lets mount.ts check and
 * rewrite it first, then send it on uncompressed. An encoding this can't decode is refused, so a
 * body is never served without being read.
 */
export async function decodedBody(request: IncomingMessage): Promise<Buffer> {
  const header = request.headers["content-encoding"];
  const encodings = (Array.isArray(header) ? header.join(",") : (header ?? ""))
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value && value !== "identity");
  if (encodings.length > MAX_ENCODING_LAYERS)
    throw new UnreadableBodyError("Too many Content-Encoding layers.", 415);
  let stream: AsyncIterable<Uint8Array> = bounded(request);
  for (const encoding of encodings.reverse()) {
    stream = bounded(Readable.from(stream).pipe(decompressor(encoding)));
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function decompressor(encoding: string) {
  if (encoding === "zstd") return createZstdDecompress();
  if (encoding === "gzip" || encoding === "x-gzip") return createGunzip();
  if (encoding === "deflate") return createInflate();
  if (encoding === "br") return createBrotliDecompress();
  throw new UnreadableBodyError(`Unsupported Content-Encoding '${encoding}'.`, 415);
}

async function* bounded(stream: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BODY_BYTES) throw new UnreadableBodyError("Request body is too large.", 413);
    yield chunk;
  }
}
