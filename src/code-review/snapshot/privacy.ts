import { redactSecrets } from "../../lib/redact.js";

const credentialPath =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.netrc|auth\.json|credentials\.json)$|\.(?:pem|p12|pfx|key)$/i;

export function isReviewablePath(path: string) {
  return !credentialPath.test(path) && redactSecrets(path) === path;
}

export function hasPossibleReviewSecret(text: string) {
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text) || redactSecrets(text) !== text;
}
