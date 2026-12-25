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

/** The package registries without GitHub, which holds the change a task was built from. */
export const REGISTRY_HOSTS_WITHOUT_GITHUB: readonly string[] = PACKAGE_REGISTRY_HOSTS.filter(
  (host) => !/(^|\.)github(usercontent)?\.com$/.test(host),
);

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
