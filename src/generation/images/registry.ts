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
  const path = candidateImagePath(runId, candidateId);
  return { agent: `${path}/agent`, verifier: `${path}/verifier` };
}

/** The repository path of a candidate's shared verification base image: `<runId>/<candidateId>/base`. */
export function candidateBaseImageName(runId: string, candidateId: string): string {
  return `${candidateImagePath(runId, candidateId)}/base`;
}

function candidateImagePath(runId: string, candidateId: string): string {
  return [runId, candidateId].map(imageComponent).join("/");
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
 * Orders unkept digests so OCI image indices are deleted before their child manifests, while
 * protecting every child manifest reachable from a kept root digest.
 */
async function deleteUnkeptFromOci(
  client: OciRegistryClient,
  name: string,
  keeps: (digest: string) => Promise<boolean>,
): Promise<number> {
  const all = await client.listDigests(name);
  if (all.length === 0) return 0;
  const keptRoots: string[] = [];
  const unkept: string[] = [];
  for (const digest of all) {
    if (await keeps(digest)) keptRoots.push(digest);
    else unkept.push(digest);
  }
  if (unkept.length === 0) return 0;
  let removable = unkept;
  let protectedDigests: Set<string> | undefined;
  if (client.childDigests) {
    protectedDigests = new Set<string>(keptRoots);
    for (const root of keptRoots) {
      for (const child of await client.childDigests(name, root)) protectedDigests.add(child);
    }
    removable = unkept.filter((digest) => !protectedDigests?.has(digest));
    if (removable.length === 0) return 0;
    const removableSet = new Set(removable);
    const parentsOf = new Map<string, Set<string>>(removable.map((digest) => [digest, new Set()]));
    for (const digest of removable) {
      for (const child of await client.childDigests(name, digest)) {
        if (child !== digest && removableSet.has(child)) parentsOf.get(child)?.add(digest);
      }
    }
    const ordered: string[] = [];
    const remaining = new Set(removable);
    while (remaining.size > 0) {
      const ready = [...remaining].filter((digest) => {
        const parents = parentsOf.get(digest);
        return !parents || [...parents].every((parent) => !remaining.has(parent));
      });
      const batch = ready.length > 0 ? ready : [...remaining];
      for (const digest of batch) {
        ordered.push(digest);
        remaining.delete(digest);
      }
    }
    removable = ordered;
  }
  for (const digest of removable) await client.deleteDigest(name, digest, protectedDigests);
  return removable.length;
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
  const packages = [
    ...Object.values(candidateImageNames(runId, candidateId)),
    candidateBaseImageName(runId, candidateId),
  ];
  for (const name of packages) {
    if (isOciClient(repositoryOrClient)) {
      removed += await deleteUnkeptFromOci(repositoryOrClient, name, keeps);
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
