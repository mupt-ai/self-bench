import { z } from "zod";
import { apiHeaders } from "../../third_party/github/oauth.js";
import type { AuthConfig } from "./config.js";

const primaryEmail = z.object({
  primary: z.literal(true),
  verified: z.literal(true),
  email: z.email({ pattern: z.regexes.html5Email }).max(254),
});

/** Best effort after session issuance. Never log request URLs, response bodies or errors. */
export async function notifySignup(
  config: AuthConfig,
  token: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  const { signupSlackWebhook: webhook, githubApiUrl } = config;
  if (!webhook) return;
  try {
    const signal = AbortSignal.timeout(5000);
    const response = await fetchImpl(`${githubApiUrl}/user/emails?per_page=100`, {
      headers: apiHeaders(token),
      redirect: "error",
      signal,
    });
    if (!response.ok) return;
    const addresses: unknown = await response.json();
    if (!Array.isArray(addresses)) return;
    for (const address of addresses) {
      const result = primaryEmail.safeParse(address);
      if (!result.success) continue;
      const email = result.data.email
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;");
      const posted = await fetchImpl(webhook, {
        method: "POST",
        redirect: "error",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: `BANG! ${email} signed up on Self-Bench`,
          mrkdwn: false,
          unfurl_links: false,
          unfurl_media: false,
        }),
      });
      await posted.body?.cancel();
      return;
    }
  } catch {
    // No retries: Slack may have received the request even on timeout.
  }
}
