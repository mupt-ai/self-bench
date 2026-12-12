import { googleAccessToken } from "../lib/google-access-token.js";
import { parseImageReference } from "./image-reference.js";

/** How the worker reaches Artifact Registry; tests replace both. */
export interface RegistryAccess {
  readonly token: () => Promise<string>;
  readonly fetch: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

/** The worker's own Google identity. */
export const GOOGLE_ACCESS: RegistryAccess = {
  token: googleAccessToken,
  fetch: (input, init) => fetch(input, init),
};

/** The digest `image` (by name) is tagged `tag` at; undefined when no version has the tag. */
export async function taggedDigest(
  image: string,
  tag: string,
  access: RegistryAccess = GOOGLE_ACCESS,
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
export async function imageDigests(image: string, access: RegistryAccess): Promise<string[]> {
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

/** The address of one image version, named by digest. */
export function versionUrl(image: string): string {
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
