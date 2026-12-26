import { afterAll, beforeAll, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { taskImageRegistry } from "../src/api/routes/registry.js";
import {
  LINK_PASSWORD,
  LINK_WINDOW_MS,
  linkedImage,
  REGISTRY_GRANT_TTL_MS,
  readImageLink,
} from "../src/sandbox/registry-grant.js";

const SECRET = "s".repeat(32);
const digest = (character: string) => `sha256:${character.repeat(64)}`;
const AGENT = `run/task/agent@${digest("1")}`;
const LAYER = digest("4");

let server: Server;
let origin: string;
const asked: string[] = [];

beforeAll(async () => {
  const handle = taskImageRegistry({
    client: {
      apiHost: "upstream.test",
      scheme: "https",
      fetchV2: async (name, path) => {
        asked.push(`${name}/${path}`);
        return Response.json({ layers: [{ digest: LAYER }] });
      },
    },
  });
  server = createServer(async (request, response) => {
    await handle(request, new URL(request.url ?? "/", "http://localhost"), response, SECRET);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((done) => server.close(done)));

/** The repository part of an image's link, as a registry client asks for it. */
function repository(image: string, now?: number): string {
  const address = linkedImage("https://app.selfbench.test", image, SECRET, now);
  return address.slice("app.selfbench.test/".length).split("@")[0] ?? "";
}

const login = (password: string) => ({
  authorization: `Basic ${Buffer.from(`selfbench:${password}`).toString("base64")}`,
});

test("a link pulls its image with no grant of its own, under the image's real name", async () => {
  const at = `${origin}/v2/${repository(AGENT)}`;
  for (const headers of [{}, login(LINK_PASSWORD)]) {
    expect((await fetch(`${at}/manifests/${digest("1")}`, { headers })).status).toBe(200);
    expect((await fetch(`${at}/blobs/${LAYER}`, { headers })).status).toBe(200);
  }
  expect(asked).toContain(`run/task/agent/blobs/${LAYER}`);
  expect((await fetch(`${at}/manifests/${digest("9")}`)).status).toBe(404);
});

test("a changed or expired link, and the public password without one, open nothing", async () => {
  const link = repository(AGENT);
  const stale = repository(AGENT, Date.now() - REGISTRY_GRANT_TTL_MS);
  for (const changed of [
    link.replace("run/task/agent", "run/task/verifier"),
    link.replace("1".repeat(64), "9".repeat(64)),
    link.replace(/.(?=\/run\/)/, (last) => (last === "0" ? "1" : "0")),
    stale,
    "run/task/agent",
  ]) {
    const path = `${origin}/v2/${changed}/manifests/${digest("1")}`;
    expect((await fetch(path, { headers: login(LINK_PASSWORD) })).status).toBe(401);
  }
  expect((await fetch(`${origin}/v2/`, { headers: login(LINK_PASSWORD) })).status).toBe(200);
  expect((await fetch(`${origin}/v2/`)).status).toBe(401);
});

test("an address is reused within a window and never outlives a password grant", () => {
  const start = 100 * LINK_WINDOW_MS;
  expect(repository(AGENT, start)).toBe(repository(AGENT, start + LINK_WINDOW_MS - 1));
  const expiry = (now: number) =>
    readImageLink(repository(AGENT, now), SECRET, now)?.grant.expiresAt;
  for (const now of [start, start + LINK_WINDOW_MS - 1]) {
    expect((expiry(now) ?? 0) - now).toBeGreaterThan(LINK_WINDOW_MS);
    expect((expiry(now) ?? 0) - now).toBeLessThanOrEqual(REGISTRY_GRANT_TTL_MS);
  }
});
