import { grant, LinkError } from "@mupt-ai/dari-gateway/link/client";
import type { DariKeyLimit, DariLinkStatus } from "./connection.js";
import type { DariLinkGrants } from "./link.js";

/** Reads a connection's plans from Dari for the Credentials page; Dari's refusal comes back as text. */
export async function dariLinkStatus(
  grants: DariLinkGrants,
  orgId: number,
  credentialId: string,
): Promise<DariLinkStatus> {
  try {
    const now = await grant(await grants(orgId, credentialId));
    return {
      manageUrl: now.manageUrl,
      plans: now.plans.map((reported) => {
        const { id, kind, title, plan, account_email, state, available_at, usage } = reported;
        // Who keeps the plan's sign-in, and why it cannot serve: gateways before keep modes omit them.
        const { kept_by, device, reason } = reported as Partial<typeof reported>;
        // Gateways after dari-mono #1368 add an API key's monthly limit; older ones leave it out.
        const { spent_usd, monthly_limit_usd, limit_resets_at } = reported as Partial<DariKeyLimit>;
        return {
          id,
          kind,
          title,
          plan,
          account_email,
          state,
          available_at,
          usage,
          ...(kept_by ? { kept_by } : {}),
          ...(device ? { device } : {}),
          ...(reason ? { reason } : {}),
          ...(spent_usd === undefined ? {} : { spent_usd }),
          ...(monthly_limit_usd === undefined ? {} : { monthly_limit_usd }),
          ...(limit_resets_at === undefined ? {} : { limit_resets_at }),
        };
      }),
    };
  } catch (error) {
    if (!(error instanceof LinkError)) throw error;
    return {
      error:
        error.code === "not_configured"
          ? "Dari Link is not configured here."
          : error.unlinked
            ? "This Dari connection was revoked or expired. Choose Update Plans to connect again."
            : `Dari did not answer: ${error.message}`,
      unlinked: error.unlinked,
    };
  }
}
