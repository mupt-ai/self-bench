import { redactSecrets } from "../../lib/redact.js";

const credentialPath =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.netrc|auth\.json|credentials\.json)$|\.(?:pem|p12|pfx|key)$/i;

export function isReviewablePath(path: string) {
  return !credentialPath.test(path) && redactSecrets(path) === path;
}

export function hasPossibleReviewSecret(text: string) {
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text) || redactSecrets(text) !== text;
}

/** Git quotes unusual filenames by default. Fail closed instead of guessing the pathname. */
export function hasSensitiveReviewDiff(diff: string) {
  return (
    hasPossibleReviewSecret(diff) ||
    [...diff.matchAll(/^(?:--- |\+\+\+ )(.+?)(?:\t.*)?$/gm)].some(([, name]) => {
      if (name === "/dev/null") return false;
      return !name || !/^[ab]\//.test(name) || !isReviewablePath(name.slice(2));
    })
  );
}
