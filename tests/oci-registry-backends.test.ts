import { expect, test } from "bun:test";
import {
  BatchDeleteImageCommand,
  CreateRepositoryCommand,
  GetAuthorizationTokenCommand,
  ListImagesCommand,
} from "@aws-sdk/client-ecr";
import {
  candidateImageNames,
  discardCandidateImages,
  removeRegistryImage,
} from "../src/generation/images/registry.js";
import { createOciRegistryClient } from "../src/registry/index.js";

const digest = (char: string) => `sha256:${char.repeat(64)}`;

test("AWS ECR protects kept index children, cleans superseded/orphaned children, and tolerates missing repos", async () => {
  const repository = "123456789012.dkr.ecr.us-east-1.amazonaws.com/selfbench-tasks";
  const names = candidateImageNames("run-1", "cand-1");
  const indexKept = digest("b");
  const childKept = digest("c");
  const attestKept = digest("d");
  const indexOld = digest("a");
  const childOld = digest("e");
  const orphan = digest("9");

  const manifests: Record<string, { manifests?: { digest: string }[] }> = {
    [indexKept]: { manifests: [{ digest: childKept }, { digest: attestKept }] },
    [childKept]: {},
    [attestKept]: {},
    [indexOld]: { manifests: [{ digest: childOld }, { digest: childKept }] },
    [childOld]: {},
    [orphan]: {},
  };
  const deletedBatches: { repo: string; digests: string[] }[] = [];
  const created: string[] = [];

  const ecrClient = {
    send: async (command: unknown) => {
      if (command instanceof GetAuthorizationTokenCommand) {
        return {
          authorizationData: [
            {
              authorizationToken: Buffer.from("AWS:token").toString("base64"),
              expiresAt: new Date(Date.now() + 3_600_000),
            },
          ],
        };
      }
      if (command instanceof CreateRepositoryCommand) {
        const name = command.input.repositoryName ?? "";
        created.push(name);
        const err = new Error(name.endsWith("/agent") ? "exists" : "denied");
        err.name = name.endsWith("/agent")
          ? "RepositoryAlreadyExistsException"
          : "AccessDeniedException";
        throw err;
      }
      if (command instanceof ListImagesCommand) {
        if (command.input.repositoryName === `selfbench-tasks/${names.agent}`) {
          if (!command.input.nextToken) {
            return {
              imageIds: [
                { imageDigest: childOld },
                { imageDigest: indexOld },
                { imageDigest: orphan },
              ],
              nextToken: "p2",
            };
          }
          return {
            imageIds: [
              { imageDigest: indexKept },
              { imageDigest: childKept },
              { imageDigest: attestKept },
            ],
          };
        }
        const err = new Error("missing");
        err.name = "RepositoryNotFoundException";
        throw err;
      }
      if (command instanceof BatchDeleteImageCommand) {
        const repo = command.input.repositoryName ?? "";
        const digests = (command.input.imageIds ?? [])
          .map((id) => id.imageDigest ?? "")
          .filter(Boolean);
        deletedBatches.push({ repo, digests });
        if (digests.includes(digest("f"))) {
          return { failures: [{ failureCode: "InvalidImageDigest", failureReason: "bad digest" }] };
        }
        return {
          failures: digests
            .filter((d) => d === digest("0") || d === childKept)
            .map((d) => ({
              failureCode: d === childKept ? "ImageReferencedByManifestList" : "ImageNotFound",
            })),
        };
      }
      throw new Error("unexpected ECR command");
    },
  };

  const ecrFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    const d = /\/manifests\/(sha256:[0-9a-f]{64})$/.exec(url)?.[1];
    if (d && d in manifests) return Response.json(manifests[d]);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const client = createOciRegistryClient(
    {
      repository,
      auth: { kind: "aws-ecr", accountId: "123456789012", region: "us-east-1" },
    },
    { ecrClient, fetch: ecrFetch },
  );

  await client.ensureRepository?.(names.agent);
  await client.ensureRepository?.(names.verifier);
  expect(created).toEqual([`selfbench-tasks/${names.agent}`, `selfbench-tasks/${names.verifier}`]);

  const removed = await discardCandidateImages(client, "run-1", "cand-1", [
    `${repository}/${names.agent}@${indexKept}`,
  ]);
  expect(removed).toBe(3);

  const flatDeleted = deletedBatches.flatMap((batch) => batch.digests);
  // Parent index is deleted before its child manifest; orphan is also deleted.
  expect(flatDeleted.indexOf(indexOld)).toBeGreaterThanOrEqual(0);
  expect(flatDeleted.indexOf(childOld)).toBeGreaterThan(flatDeleted.indexOf(indexOld));
  expect(flatDeleted).toContain(orphan);
  // Kept index and ALL of its children (including shared childKept) are never targeted for deletion.
  expect(flatDeleted).not.toContain(indexKept);
  expect(flatDeleted).not.toContain(childKept);
  expect(flatDeleted).not.toContain(attestKept);

  // ImageNotFound is idempotent; real ECR failures and foreign repositories throw.
  await removeRegistryImage(`${repository}/${names.agent}@${digest("0")}`, client);
  await expect(
    removeRegistryImage(`${repository}/${names.agent}@${digest("f")}`, client),
  ).rejects.toThrow("bad digest");
  await expect(
    removeRegistryImage(`docker.io/library/node@${digest("a")}`, client),
  ).rejects.toThrow("is not by digest in");
});

test("Generic OCI client cleans up via tags/list + HEAD + DELETE and tolerates 405 Method Not Allowed", async () => {
  const repository = "harbor.internal.example.com/selfbench/tasks";
  const names = candidateImageNames("run-2", "cand-2");
  const deletedUrls: string[] = [];

  const ociFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method === "GET" && url.includes(`/${names.agent}/tags/list`)) {
      if (!url.includes("last=t1")) {
        return Response.json(
          { tags: ["t1"] },
          {
            headers: {
              link: `</v2/selfbench/tasks/${names.agent}/tags/list?n=1&last=t1>; rel="next"`,
            },
          },
        );
      }
      return Response.json({ tags: ["t2"] });
    }
    if (method === "GET" && url.includes("/tags/list")) {
      return new Response("not found", { status: 404 });
    }
    if (method === "HEAD" && url.endsWith("/manifests/t1")) {
      return new Response(null, { status: 200, headers: { "docker-content-digest": digest("1") } });
    }
    if (method === "HEAD" && url.endsWith("/manifests/t2")) {
      return new Response(null, { status: 200, headers: { "docker-content-digest": digest("2") } });
    }
    if (method === "DELETE") {
      deletedUrls.push(url);
      if (url.endsWith(digest("5"))) return new Response("disabled", { status: 405 });
      if (url.endsWith(digest("3"))) return new Response("forbidden", { status: 403 });
      return new Response(null, { status: 202 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const client = createOciRegistryClient(
    { repository, auth: { kind: "basic", username: "robot", password: "secret" } },
    { fetch: ociFetch },
  );

  const removed = await discardCandidateImages(client, "run-2", "cand-2", [
    `${repository}/${names.agent}@${digest("2")}`,
  ]);
  expect(removed).toBe(1);
  expect(deletedUrls).toEqual([
    `https://harbor.internal.example.com/v2/selfbench/tasks/${names.agent}/manifests/${digest("1")}`,
  ]);

  // 405 (registry delete disabled) is non-fatal; 403 fails loudly.
  await removeRegistryImage(`${repository}/${names.agent}@${digest("5")}`, client);
  await expect(
    removeRegistryImage(`${repository}/${names.agent}@${digest("3")}`, client),
  ).rejects.toThrow("answered 403");
});

test("OCI manifest DELETE requests delete scope when Bearer challenge omits scope", async () => {
  const repository = "harbor.internal.example.com/selfbench/tasks";
  const requestedScopes: string[] = [];
  const ociFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("authorization");
    if (url.startsWith("https://harbor.internal.example.com/service/token")) {
      const scope = new URL(url).searchParams.get("scope") ?? "";
      requestedScopes.push(scope);
      return Response.json({ token: scope.endsWith(":delete") ? "del-token" : "pull-token" });
    }
    if (init?.method === "DELETE") {
      if (auth === "Bearer del-token") return new Response(null, { status: 202 });
      return new Response("unauthorized", {
        status: 401,
        headers: {
          "www-authenticate":
            'Bearer realm="https://harbor.internal.example.com/service/token",service="harbor-registry"',
        },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const client = createOciRegistryClient(
    { repository, auth: { kind: "basic", username: "robot", password: "secret" } },
    { fetch: ociFetch },
  );
  await removeRegistryImage(`${repository}/run-1/cand-1/agent@${digest("7")}`, client);
  expect(requestedScopes).toEqual(["repository:selfbench/tasks/run-1/cand-1/agent:delete"]);
});
