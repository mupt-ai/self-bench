import { googleAccessToken } from "../../lib/google-access-token.js";
import type { OciRegistryClient } from "../../registry/types.js";
import { parseImageReference } from "../task/image-registry.js";

/** How the worker reaches Artifact Registry; tests replace both. */
export interface RegistryAccess {
  readonly token: () => Promise<string>;
  readonly fetch: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

const GOOGLE: RegistryAccess = {
  token: googleAccessToken,
  fetch: (input, init) => fetch(input, init),
};
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;

function isOciClient(value: unknown): value is OciRegistryClient {
  return typeof value === "object" && value !== null && "deleteDigest" in value;
}

/** The repository path of a run's candidate's images: `<runId>/<candidateId>/{agent,verifier}`. */
export function candidateImageNames(
  runId: string,
  candidateId: string,
): { readonly agent: string; readonly verifier: string } {
  const path = [runId, candidateId].map(imageComponent).join("/");
  return { agent: `${path}/agent`, verifier: `${path}/verifier` };
}

/** Lowercase letters and digits joined by single separators, as a registry path component. */
function imageComponent(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 100)
      .replace(/^-+|-+$/g, "") || "x"
  );
}

/**
 * Deletes one image version from the task image registry (GCP Artifact Registry, AWS ECR, or
 * generic OCI v2). An image already gone is not an error, so a retried removal finishes.
 */
export async function removeRegistryImage(
  image: string,
  target: RegistryAccess | OciRegistryClient = GOOGLE,
): Promise<void> {
  if (isOciClient(target)) {
    const prefix = `${target.repository}/`;
    const at = image.indexOf("@");
    const name = at > prefix.length ? image.slice(prefix.length, at) : "";
    const digest = at !== -1 ? image.slice(at + 1) : "";
    if (!image.startsWith(prefix) || !name || !SHA256_DIGEST.test(digest)) {
      throw new Error(`Image ${image} is not by digest in ${target.repository}`);
    }
    await target.deleteDigest(name, digest);
    return;
  }
  const response = await target.fetch(`${versionUrl(image)}?force=true`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${await target.token()}` },
  });
  if (!response.ok && response.status !== 404)
    throw new Error(`Artifact Registry answered ${response.status} deleting a task image`);
}

/**
 * Deletes every image a candidate built except `keep` (its accepted pair, or a test of each digest):
 * the attempts verification rejected, or all of them for a candidate that was not accepted. Returns
 * how many went.
 */
export async function discardCandidateImages(
  repositoryOrClient: string | OciRegistryClient,
  runId: string,
  candidateId: string,
  keep: readonly string[] | ((digest: string) => Promise<boolean>),
  access: RegistryAccess = GOOGLE,
): Promise<number> {
  const kept = new Set(
    typeof keep === "function" ? [] : keep.map((image) => image.slice(image.indexOf("@") + 1)),
  );
  const keeps = typeof keep === "function" ? keep : async (digest: string) => kept.has(digest);
  let removed = 0;
  for (const name of Object.values(candidateImageNames(runId, candidateId))) {
    if (isOciClient(repositoryOrClient)) {
      for (const digest of await repositoryOrClient.listDigests(name)) {
        if (await keeps(digest)) continue;
        await repositoryOrClient.deleteDigest(name, digest);
        removed += 1;
      }
      continue;
    }
    const image = `${repositoryOrClient}/${name}`;
    for (const digest of await versions(image, access)) {
      if (await keeps(digest)) continue;
      await removeRegistryImage(`${image}@${digest}`, access);
      removed += 1;
    }
  }
  return removed;
}

/** The digest `image` (by name) is tagged `tag` at; undefined when no version has the tag. */
export async function taggedDigest(
  image: string,
  tag: string,
  access: RegistryAccess = GOOGLE,
): Promise<string | undefined> {
  const response = await access.fetch(packageUrl(image, `/tags/${encodeURIComponent(tag)}`), {
    headers: { authorization: `Bearer ${await access.token()}` },
  });
  if (response.status === 404) return undefined;
  if (!response.ok)
    throw new Error(`Artifact Registry answered ${response.status} reading a task image tag`);
  const version = ((await response.json()) as { version?: string }).version ?? "";
  const digest = version.slice(version.lastIndexOf("/") + 1);
  return /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : undefined;
}

/** The digests of every version of one image; none when the registry never had it. */
async function versions(image: string, access: RegistryAccess): Promise<string[]> {
  const digests: string[] = [];
  let page = "";
  do {
    const url = new URL(packageUrl(image, `/versions`));
    url.searchParams.set("pageSize", "1000");
    if (page) url.searchParams.set("pageToken", page);
    const response = await access.fetch(url, {
      headers: { authorization: `Bearer ${await access.token()}` },
    });
    if (response.status === 404) return digests;
    if (!response.ok)
      throw new Error(`Artifact Registry answered ${response.status} listing task images`);
    const body = (await response.json()) as {
      versions?: { name?: string }[];
      nextPageToken?: string;
    };
    for (const version of body.versions ?? []) {
      const digest = version.name?.slice(version.name.lastIndexOf("/") + 1);
      if (digest && /^sha256:[0-9a-f]{64}$/.test(digest)) digests.push(digest);
    }
    page = body.nextPageToken ?? "";
  } while (page);
  return digests;
}

function versionUrl(image: string): string {
  const parsed = parseImageReference(image);
  if (!parsed?.digest) throw new Error("Not an Artifact Registry image by digest");
  return packageUrl(image, `/versions/${parsed.digest}`);
}

/** `<package URL><suffix>` for an image (by name or digest) in an Artifact Registry repository. */
function packageUrl(image: string, suffix: string): string {
  const parsed = parseImageReference(image);
  const [project, repository, ...name] = parsed?.repository.split("/") ?? [];
  const location = parsed?.host.replace(/-docker\.pkg\.dev$/, "");
  if (!parsed || !project || !repository || !name.length || location === parsed.host)
    throw new Error("Not an Artifact Registry image");
  return (
    `https://artifactregistry.googleapis.com/v1/projects/${project}/locations/${location}` +
    `/repositories/${repository}/packages/${encodeURIComponent(name.join("/"))}${suffix}`
  );
}
