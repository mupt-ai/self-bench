import { docsPaths } from "../../contracts/docs-checks.js";
import { docsChoices, docsSnapshots } from "../docs-snapshots.js";
import { pickDocs } from "./docs-picker.js";

// A SelfBench API key must never unlock its owner's stored GitHub OAuth token.
// Read the connected repository by immutable GitHub ID with the caller's own access.
export async function readDocs(
  deploymentApi: string,
  fullName: string,
  id: number,
  paths: string | undefined,
  pr?: number,
  excerpt = false,
) {
  // The server can confirm the GitHub host, never choose a destination for a local token.
  const cloud = "https://api.github.com";
  const api = (process.env.GITHUB_API_URL || cloud).replace(/\/+$/, "");
  const url = new URL(api);
  if (
    api !== deploymentApi.replace(/\/+$/, "") ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Set GITHUB_API_URL to your deployment's trusted GitHub API URL before reading docs.",
    );
  }
  const token =
    api === cloud
      ? process.env.GH_TOKEN || process.env.GITHUB_TOKEN
      : process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN;
  const root = `${api}/repositories/${id}`;
  const read = async (path: string) => {
    const res = await fetch(path ? `${root}/${path}` : `${api}/repos/${fullName}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      redirect: path ? "error" : "follow",
    });
    if (!res.ok)
      throw new Error(
        `GitHub returned ${res.status}. Check repository access, ${api === cloud ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN"} and the PR number.`,
      );
    return res.json();
  };
  const info = await read("");
  if (info.id !== id || !info.full_name || !info.default_branch)
    throw new Error("GitHub did not return the connected repository.");
  // Snapshot the same tree the user browsed, even if the branch advances during selection.
  const metadata = new Map<string, unknown>();
  const cached = async (path: string) => {
    if (path.startsWith("git/blobs/")) return read(path);
    if (!metadata.has(path)) metadata.set(path, await read(path));
    return metadata.get(path);
  };
  paths ??= await pickDocs(await docsChoices(cached, info.default_branch, pr));
  const snapshots = await docsSnapshots(cached, info.default_branch, docsPaths(paths), pr, excerpt);
  return { repo: String(info.full_name), snapshots, paths };
}
