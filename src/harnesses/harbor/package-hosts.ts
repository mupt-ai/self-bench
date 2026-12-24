import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../lib/util.js";

/**
 * What a greenfield agent and verifier may install a stack from, by ecosystem: the registries of
 * the runtimes the task image carries (Node, Python, Go, a JDK) and the hosts their installs
 * download from (toolchains, native prebuilds, module archives). Package and download hosts only,
 * so neither agent nor untrusted code during verification can browse the web or exfiltrate data.
 */
export const PACKAGE_REGISTRY_HOSTS = [
  // Node: npm, Yarn, pnpm and Bun installs; node-gyp headers; Prisma engines; JSR.
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "nodejs.org",
  "binaries.prisma.sh",
  "jsr.io",
  // Python: pip and uv.
  "pypi.org",
  "files.pythonhosted.org",
  // Go: module zips are served from Google Cloud Storage.
  "proxy.golang.org",
  "sum.golang.org",
  "storage.googleapis.com",
  "go.dev",
  "dl.google.com",
  // JVM: Maven Central and Gradle.
  "repo.maven.apache.org",
  "repo1.maven.org",
  "plugins.gradle.org",
  "services.gradle.org",
  "downloads.gradle.org",
  // Release assets, source archives and git dependencies: native prebuilds, uv's Pythons.
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
] as const;

const GITHUB_HOST = /(^|\.)github(usercontent)?\.com$/;

const HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/**
 * Additional package registry hostnames an operator allows wherever the registries above are
 * (`SELFBENCH_EXTRA_PACKAGE_HOSTS`, comma-separated), e.g. internal Artifactory or CodeArtifact
 * mirrors on private networks.
 */
export function extraPackageRegistryHosts(env: NodeJS.ProcessEnv): string[] {
  const raw = env.SELFBENCH_EXTRA_PACKAGE_HOSTS?.trim();
  if (!raw) return [];
  const hosts: string[] = [];
  for (const part of raw.split(",")) {
    const host = part.trim().toLowerCase();
    if (!host) continue;
    if (!HOSTNAME_PATTERN.test(host)) {
      throw new Error(`invalid hostname in SELFBENCH_EXTRA_PACKAGE_HOSTS: ${host}`);
    }
    hosts.push(host);
  }
  return hosts;
}

/**
 * The hosts an older task's verifier may reach. Before verifiers went offline, tasks were built and
 * checked with public grading, and some of their tests install packages. Those keep the package
 * registries, but not GitHub, which holds the source each task's change came from.
 */
export function olderVerifierHosts(
  verifier: Record<string, unknown>,
  extraHosts: string[],
  gradingHosts: readonly string[] = [],
): string[] {
  const environment = isRecord(verifier.environment) ? verifier.environment : {};
  const { network_mode: mode, allowed_hosts: allowed } =
    environment.network_mode === undefined ? verifier : environment;
  const registries = PACKAGE_REGISTRY_HOSTS.filter((host) => !GITHUB_HOST.test(host));
  const hosts = [...new Set([...registries, ...extraHosts])];
  // Preparing a task again finds the list this wrote, with the repository's own hosts after it.
  const written = [...new Set([...hosts, ...gradingHosts])];
  const prepared = mode === "allowlist" && isDeepStrictEqual(allowed, written);
  return mode === "public" || prepared ? hosts : [];
}
