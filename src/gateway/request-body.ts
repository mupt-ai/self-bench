import type { IncomingMessage } from "node:http";
import { Transform } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createZstdDecompress,
} from "node:zlib";
import { HttpError } from "@mupt-ai/dari-gateway/http/errors";

/** The gateway's own limits (dari-gateway's ingress/json.js), so this refuses nothing it serves. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_ENCODING_LAYERS = 3;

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
    throw new HttpError(415, "Too many Content-Encoding layers.", "unsupported_content_encoding");
  // pipeline, not pipe: an error in any layer, or on the request, must reach the reader.
  const decoders = encodings.reverse().flatMap((encoding) => [bounded(), decompressor(encoding)]);
  const output = bounded();
  const [, body] = await Promise.all([pipeline([request, ...decoders, output]), buffer(output)]);
  return body;
}

function decompressor(encoding: string) {
  if (encoding === "zstd") return createZstdDecompress();
  if (encoding === "gzip" || encoding === "x-gzip") return createGunzip();
  if (encoding === "deflate") return createInflate();
  if (encoding === "br") return createBrotliDecompress();
  throw new HttpError(
    415,
    `Unsupported Content-Encoding '${encoding}'.`,
    "unsupported_content_encoding",
  );
}

/** Passes bytes through until there are more than the gateway would take. */
function bounded(): Transform {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.byteLength;
      if (bytes > MAX_BODY_BYTES)
        done(new HttpError(413, "Request body is too large.", "request_entity_too_large"));
      else done(null, chunk);
    },
  });
}
