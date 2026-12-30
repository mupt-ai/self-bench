import { hasPossibleReviewSecret, isReviewablePath } from "../snapshot/privacy.js";
import type { FileChange } from "./github.js";

/** Security work stays out of generation: it is never described to a model or built into a case. */
export function excluded(text: string) {
  return /\b(?:security|vulnerabilit\w*|cve|exploit|xss|csrf|rce|injection|prototype[\s_-]*pollution|bypass authentication)\b/i.test(
    text.replace(/\*\*Security review:\*\*[ \t]+not needed:/gi, ""),
  );
}

export function isSource(path: string) {
  return (
    /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|scala|swift|cs|cpp|cc|c|h|php|lua|sql|exs?|dart|vue|svelte)$/i.test(
      path,
    ) &&
    !/(^|[/. _-])(?:tests?|testing|specs?|fixtures?|snapshots?|generated|vendor|mocks?|__tests__)([/. _-]|$)/i.test(
      path,
    )
  );
}

/**
 * The part of a change that models may read, up to `limit` characters. Files with no text diff,
 * possible credentials or security content are left out; `first` paths, then source, lead.
 */
export function sharedPatch(files: readonly FileChange[], limit: number, first: string[] = []) {
  const rank = (path: string) => (first.includes(path) ? 0 : isSource(path) ? 1 : 2);
  const parts = files
    .filter(
      ({ filename, previous_filename, patch }) =>
        patch &&
        isReviewablePath(filename) &&
        (!previous_filename || isReviewablePath(previous_filename)) &&
        !excluded(patch) &&
        !hasPossibleReviewSecret(patch),
    )
    .sort((a, b) => rank(a.filename) - rank(b.filename))
    .map(({ filename, patch }) => `${filename}\n${patch}`);
  const text = parts.join("\n\n");
  return text.length > limit ? `${text.slice(0, limit)}\n[Rest of the change not shown]` : text;
}
