import type { IncomingMessage, ServerResponse } from "node:http";
import { readBundleVideo } from "../../artifacts/bundle.js";
import type { ArtifactStore } from "../../artifacts/index.js";
import { sendJson } from "../http.js";

export async function serveBundleVideo(
  request: IncomingMessage,
  response: ServerResponse,
  store: ArtifactStore,
  key: string,
  path: string,
): Promise<void> {
  const video = await readBundleVideo(store, key, path);
  if (!video) {
    sendJson(response, 404, { error: "Video is not available for preview" });
    return;
  }
  const length = video.bytes.length;
  const range = request.headers.range;
  let start = 0;
  let end = length - 1;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match?.[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    } else if (match?.[2]) {
      start = Math.max(0, length - Number(match[2]));
    } else {
      start = length;
    }
    if (start > end) {
      response.writeHead(416, {
        "content-range": `bytes */${length}`,
        "cache-control": "no-store",
      });
      response.end();
      return;
    }
  }
  response.writeHead(range ? 206 : 200, {
    "content-type": video.type,
    "content-length": end - start + 1,
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'",
    "cache-control": "no-store",
    ...(range ? { "content-range": `bytes ${start}-${end}/${length}` } : {}),
  });
  response.end(video.bytes.subarray(start, end + 1));
}
