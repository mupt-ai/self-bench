import type {
  ArtifactRef,
  RunRequest,
  VerificationFingerprints,
  VerifyCache,
} from "../../contracts/index.js";
import { sha256 } from "../../lib/hash.js";
import type { CachedGates, HarborGates } from "./harbor-gates.js";

/** Tenant-scoped shared BuildKit cache key so candidates on the same repo reuse base layers. */
export function sharedRepoCacheKey(run: RunRequest): string | undefined {
  if (!run.repository.url) return undefined;
  const scope = run.generation ? String(run.generation.orgId ?? run.generation.ownerId) : run.runId;
  return sha256(`${scope}\0${run.repository.url}`).slice(0, 24);
}

/** Matches a compile's fingerprints against prior verification state for this candidate. */
export function matchVerifyCache(
  cache: VerifyCache | undefined,
  fingerprints: VerificationFingerprints | undefined,
): { readonly cachedBaseImage?: string; readonly cachedGates?: CachedGates } {
  if (!cache || !fingerprints) return {};
  const cachedBaseImage = cache.base?.digest === fingerprints.base ? cache.base.image : undefined;
  const cachedNop = cache.nop?.digest === fingerprints.nop ? cache.nop : undefined;
  const cachedOracle =
    cachedNop && cache.oracle?.digest === fingerprints.oracle ? cache.oracle.oracle : undefined;
  const cachedGates: CachedGates | undefined =
    cachedNop || cachedOracle
      ? {
          ...(cachedNop ? { nop: cachedNop } : {}),
          ...(cachedOracle ? { oracle: cachedOracle } : {}),
        }
      : undefined;
  return {
    ...(cachedBaseImage ? { cachedBaseImage } : {}),
    ...(cachedGates ? { cachedGates } : {}),
  };
}

/** Merges newly verified artifacts and passed gates into the candidate's reusable verify cache. */
export function nextVerifyCache(
  previous: VerifyCache | undefined,
  update: {
    readonly keepSnapshot: boolean;
    readonly snapshot?: ArtifactRef;
    readonly fingerprints?: VerificationFingerprints;
    readonly baseImage?: string;
    readonly gates: HarborGates;
  },
): VerifyCache {
  const { fingerprints, baseImage, gates } = update;
  return {
    ...(update.keepSnapshot && update.snapshot ? { snapshot: update.snapshot } : {}),
    ...(fingerprints && baseImage
      ? { base: { digest: fingerprints.base, image: baseImage } }
      : previous?.base
        ? { base: previous.base }
        : {}),
    ...(fingerprints && gates.build.ok && gates.smoke.ok && gates.nop.ok
      ? {
          nop: {
            digest: fingerprints.nop,
            build: gates.build,
            smoke: gates.smoke,
            nop: gates.nop,
          },
        }
      : previous?.nop
        ? { nop: previous.nop }
        : {}),
    ...(fingerprints && gates.oracle.ok
      ? { oracle: { digest: fingerprints.oracle, oracle: gates.oracle } }
      : previous?.oracle
        ? { oracle: previous.oracle }
        : {}),
  };
}
