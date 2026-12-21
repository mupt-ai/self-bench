import { spyOn } from "bun:test";

/** The sign-in replies a connected private account takes; `id` makes each account's own. */
export const accessToken = (id: string) =>
  `a.${Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: id } }),
  ).toString("base64url")}.z`;

function signedIn(id: string) {
  return Response.json({
    access_token: accessToken(id),
    refresh_token: `secret-refresh-${id}`,
    expires_in: 3600,
    id_token: accessToken(id),
    account: { email_address: `${id}@private.test` },
  });
}

/**
 * Lets the site and gateway servers through and answers every call to a provider from `replies`
 * (or `upstream`, when none is queued), noting each call's bearer token.
 */
export function providers(origins: string[], upstream: () => Response) {
  const original = globalThis.fetch;
  const replies: Response[] = [];
  const calls: { path: string; authorization: string; body: string }[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const target = new URL(input instanceof Request ? input.url : input);
    if (origins.includes(target.origin)) return original(input, init);
    const reply = replies.shift();
    if (reply) return reply;
    if (target.pathname.endsWith("/usage")) return Response.json({});
    calls.push({
      path: target.pathname,
      authorization: new Headers(init?.headers).get("authorization") ?? "",
      body: String(init?.body ?? ""),
    });
    return upstream();
  }) as typeof fetch);
  return { replies, calls, restore: () => spy.mockRestore() };
}

/** Connects a Codex or Claude Code account through the app's own sign-in route. */
export async function connect(
  site: { request(path: string, init?: RequestInit, user?: number | null): Promise<Response> },
  replies: Response[],
  kind: "openai_codex" | "anthropic_claude_code",
  name: string,
  user = 1,
) {
  const path = "/api/orgs/avyay/subscriptions";
  const post = (body: unknown) =>
    site.request(path, { method: "POST", body: JSON.stringify(body) }, user);
  const codex = kind === "openai_codex";
  if (codex)
    replies.push(
      Response.json({ device_auth_id: "device", user_code: "user", interval: 1, expires_in: 120 }),
      Response.json({ authorization_code: "code", code_verifier: "verifier" }),
    );
  replies.push(signedIn(name));
  const { authorization, attempt } = await (await post({ name, kind })).json();
  if (codex) await Bun.sleep(1050);
  const state = new URL(authorization.url).searchParams.get("state");
  const done = await post({ attempt, ...(codex ? {} : { code: `code#${state}` }) });
  if (!done.ok) throw Error(await done.text());
  const rows = await (await site.request(path, {}, user)).json();
  return rows.find((row: { name: string }) => row.name === name);
}
