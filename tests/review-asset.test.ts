import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { sendReviewAsset } from "../src/api/http.js";

// A file of this test's own in the app's build folder, which may not have been built.
const name = `asset-test-${process.pid}.js`;
const assets = resolve(import.meta.dir, "../dist/review/assets");
const script = "export const benchmark = 1;\n".repeat(200);
let server: Server;
let base: string;

beforeAll(async () => {
  await mkdir(assets, { recursive: true });
  await writeFile(resolve(assets, name), script);
  server = createServer((request, response) => {
    void sendReviewAsset(request, response, request.url ?? "/");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  server.close();
  await rm(resolve(assets, name), { force: true });
});

test.each([
  ["gzip, br", "br", brotliDecompressSync],
  ["gzip", "gzip", gunzipSync],
  ["identity", null, (bytes: Buffer) => bytes],
] as const)("an app script asked for with %s is sent as %s", async (accept, encoding, decode) => {
  // Without the client decompressing, so the bytes on the wire are checked.
  const response = await fetch(`${base}/assets/${name}`, {
    headers: { "accept-encoding": accept },
    decompress: false,
  } as RequestInit);
  expect(response.headers.get("content-encoding")).toBe(encoding);
  expect(response.headers.get("vary")).toBe("Accept-Encoding");
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.headers.get("content-length")).toBe(String(bytes.byteLength));
  expect(decode(bytes).toString()).toBe(script);
});
