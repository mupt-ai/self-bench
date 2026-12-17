import { DARI_LINK_CALLBACK_PATH } from "../../src/gateway/dari-link/link.js";

export { checkSetup, plans } from "../../src/gateway/dari-link/private-app.js";

export function callback(origin: string) {
  const url = new URL(origin);
  if (
    url.protocol !== "https:" ||
    url.hostname.includes("*") ||
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    (origin !== url.origin && origin !== `${url.origin}/`)
  )
    throw Error("Expected a canonical HTTPS origin");
  return new URL(DARI_LINK_CALLBACK_PATH, url).href;
}
