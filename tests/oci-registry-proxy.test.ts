import { afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { taskImageRegistry } from "../src/api/routes/registry.js";
import { createOciRegistryClient, type OciRegistryClient } from "../src/registry/index.js";
import { REGISTRY_USERNAME, signRegistryGrant } from "../src/sandbox/registry-grant.js";

const SECRET = "s".repeat(32);
const digest = (character: string) => `sha256:${character.repeat(64)}`;
const MANIFEST = digest("2");
const CONFIG = digest("3");
const LAYER = digest("4");

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serveClient(client: OciRegistryClient): Promise<string> {
  const handle = taskImageRegistry({ client });
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (!(await handle(request, url, response, SECRET))) response.writeHead(418).end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function login(images: string[]): Record<string, string> {
  const password = signRegistryGrant({ images, expiresAt: Date.now() + 60_000 }, SECRET);
  return {
    authorization: `Basic ${Buffer.from(`${REGISTRY_USERNAME}:${password}`).toString("base64")}`,
  };
}

test("AWS ECR upstream fetches an ECR token, redirects blobs to S3, and refreshes on 401", async () => {
  const ecrRepo = "123456789012.dkr.ecr.us-east-1.amazonaws.com/selfbench-tasks";
  let tokenCalls = 0;
  let rejectedOnce = false;
  const ecrClient = {
    send: async () => {
      tokenCalls += 1;
      const password = tokenCalls === 1 ? "stale-token" : "fresh-token";
      return {
        authorizationData: [
          {
            authorizationToken: Buffer.from(`AWS:${password}`).toString("base64"),
            expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000),
          },
        ],
      };
    },
  };
  const ecrFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("authorization");
    if (!rejectedOnce && auth === `Basic ${Buffer.from("AWS:stale-token").toString("base64")}`) {
      rejectedOnce = true;
      return new Response("expired", { status: 401 });
    }
    expect(auth).toBe(`Basic ${Buffer.from("AWS:fresh-token").toString("base64")}`);
    if (url.endsWith(`/task-1/manifests/${MANIFEST}`)) {
      return Response.json(
        { config: { digest: CONFIG }, layers: [{ digest: LAYER }] },
        { headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" } },
      );
    }
    if (url.endsWith(`/task-1/blobs/${LAYER}`)) {
      return new Response(null, {
        status: 307,
        headers: { location: "https://prod-us-east-1-starport.s3.amazonaws.com/layer-xyz" },
      });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const origin = await serveClient(
    createOciRegistryClient(
      {
        repository: ecrRepo,
        auth: { kind: "aws-ecr", accountId: "123456789012", region: "us-east-1" },
      },
      { ecrClient, fetch: ecrFetch },
    ),
  );
  const headers = login([`task-1@${MANIFEST}`]);
  expect((await fetch(`${origin}/v2/task-1/manifests/${MANIFEST}`, { headers })).status).toBe(200);
  const blob = await fetch(`${origin}/v2/task-1/blobs/${LAYER}`, { headers, redirect: "manual" });
  expect(blob.status).toBe(307);
  expect(blob.headers.get("location")).toBe(
    "https://prod-us-east-1-starport.s3.amazonaws.com/layer-xyz",
  );
  expect(tokenCalls).toBe(2);
});

test("Harbor/GHCR upstream exchanges Basic auth via Bearer challenge and streams direct blobs", async () => {
  const harborRepo = "harbor.internal.example.com/selfbench/tasks";
  let tokenRequests = 0;
  const harborFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("authorization");
    if (url.startsWith("https://harbor.internal.example.com/service/token")) {
      tokenRequests += 1;
      expect(auth).toBe(`Basic ${Buffer.from("robot:s3cr3t").toString("base64")}`);
      expect(new URL(url).searchParams.get("scope")).toBe("repository:selfbench/tasks/task-1:pull");
      return Response.json({ token: "jwt-pull-token", expires_in: 300 });
    }
    if (auth !== "Bearer jwt-pull-token") {
      return new Response("unauthorized", {
        status: 401,
        headers: {
          "www-authenticate":
            'Bearer realm="https://harbor.internal.example.com/service/token",service="harbor-registry",scope="repository:selfbench/tasks/task-1:pull"',
        },
      });
    }
    if (
      url === `https://harbor.internal.example.com/v2/selfbench/tasks/task-1/manifests/${MANIFEST}`
    ) {
      return Response.json(
        { config: { digest: CONFIG }, layers: [{ digest: LAYER }] },
        { headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" } },
      );
    }
    if (url === `https://harbor.internal.example.com/v2/selfbench/tasks/task-1/blobs/${LAYER}`) {
      return new Response("layer-bytes", {
        status: 200,
        headers: { "content-type": "application/octet-stream", "content-length": "11" },
      });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const origin = await serveClient(
    createOciRegistryClient(
      { repository: harborRepo, auth: { kind: "basic", username: "robot", password: "s3cr3t" } },
      { fetch: harborFetch },
    ),
  );
  const headers = login([`task-1@${MANIFEST}`]);
  expect((await fetch(`${origin}/v2/task-1/manifests/${MANIFEST}`, { headers })).status).toBe(200);
  const blob = await fetch(`${origin}/v2/task-1/blobs/${LAYER}`, { headers });
  expect(blob.status).toBe(200);
  expect(await blob.text()).toBe("layer-bytes");
  // Cached Bearer token is reused across manifest resolution and blob fetch.
  expect(tokenRequests).toBe(1);
});

test("anonymous plaintext registry:2 serves manifests and streams blobs over HTTP", async () => {
  const localFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    expect(url.startsWith("http://registry:5000/v2/selfbench-tasks/")).toBe(true);
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    if (url.endsWith(`/manifests/${MANIFEST}`)) {
      return Response.json(
        { config: { digest: CONFIG }, layers: [{ digest: LAYER }] },
        { headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" } },
      );
    }
    if (url.endsWith(`/blobs/${LAYER}`)) {
      return new Response("local-layer", { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const origin = await serveClient(
    createOciRegistryClient(
      { repository: "registry:5000/selfbench-tasks", auth: { kind: "none" }, insecure: true },
      { fetch: localFetch },
    ),
  );
  const headers = login([`task-1@${MANIFEST}`]);
  const blob = await fetch(`${origin}/v2/task-1/blobs/${LAYER}`, { headers });
  expect(blob.status).toBe(200);
  expect(await blob.text()).toBe("local-layer");
});

test("HTTPS registry refuses to send Basic credentials to a plaintext HTTP Bearer realm", async () => {
  let leakedToHttp = false;
  const maliciousFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith("http://")) {
      leakedToHttp = true;
      return Response.json({ token: "stolen" });
    }
    return new Response("unauthorized", {
      status: 401,
      headers: {
        "www-authenticate": 'Bearer realm="http://evil.example/token",service="evil"',
      },
    });
  }) as typeof fetch;

  const origin = await serveClient(
    createOciRegistryClient(
      {
        repository: "harbor.internal.example.com/selfbench/tasks",
        auth: { kind: "basic", username: "robot", password: "secret" },
      },
      { fetch: maliciousFetch },
    ),
  );
  const response = await fetch(`${origin}/v2/task-1/manifests/${MANIFEST}`, {
    headers: login([`task-1@${MANIFEST}`]),
  });
  expect(response.status).toBe(502);
  expect(leakedToHttp).toBe(false);
});
