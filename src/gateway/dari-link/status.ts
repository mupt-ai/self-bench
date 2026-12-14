import { LinkError } from "@mupt-ai/dari-gateway/link/client";
import type { DariLinkStatus } from "./connection.js";
import type { DariLinkGrants } from "./link.js";

/** Reads a connection's plans from Dari for the Credentials page; Dari's refusal comes back as text. */
export async function dariLinkStatus(
  grants: DariLinkGrants,
  orgId: number,
  credentialId: string,
): Promise<DariLinkStatus> {
  try {
    const now = await (await grants(orgId, credentialId)).grant();
    return {
      manageUrl: now.manageUrl,
      // Only expose the fields used by the credentials page, never the whole grant.
      plans: now.plans.map((plan) => ({
        id: plan.id,
        kind: plan.kind,
        title: plan.title,
        plan: plan.plan,
        account_email: plan.account_email,
        state: plan.state,
        available_at: plan.available_at,
        usage: plan.usage,
        ...(plan.kept_by && { kept_by: plan.kept_by }),
        ...(plan.device && { device: plan.device }),
        ...(plan.reason && { reason: plan.reason }),
        spent_usd: plan.spent_usd,
        monthly_limit_usd: plan.monthly_limit_usd,
        limit_resets_at: plan.limit_resets_at,
      })),
    };
  } catch (error) {
    if (!(error instanceof LinkError)) throw error;
    if (error.code === "cloud_required") return { error: error.message, unlinked: true };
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
