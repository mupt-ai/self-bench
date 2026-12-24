/** Sites one repository may let its tests reach while they are graded. */
export const MAX_GRADING_HOSTS = 20;

/** A full DNS name: at least two labels, the last with a letter, so never an address or a bare name. */
const HOST =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The host a person named, as `example.com` or a pasted `https://example.com/page`; else undefined. */
export function gradingHost(value: string): string | undefined {
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[/?#].*$/, "");
  return HOST.test(host) ? host : undefined;
}

/** Splits a typed list (spaces, commas, or lines) into its hosts and the entries that are not one. */
export function parseGradingHosts(text: string): { hosts: string[]; invalid: string[] } {
  const hosts = new Set<string>();
  const invalid: string[] = [];
  for (const entry of text.split(/[\s,]+/).filter(Boolean)) {
    const host = gradingHost(entry);
    if (host) hosts.add(host);
    else invalid.push(entry);
  }
  return { hosts: [...hosts], invalid };
}
