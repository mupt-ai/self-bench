import { DariLink, LinkError } from "@mupt-ai/dari-gateway/link/client";
import React from "react";
import type { DariLinkBrowserConfig } from "../../../../src/gateway/dari-link/connection";
import { evaluationRequest } from "../evaluation/api";

/**
 * Connect with Dari: Dari opens in a popup on a link token SelfBench's server makes, where the user
 * picks the plans and API keys SelfBench may use (or changes the ones it has) and approves;
 * SelfBench's server redeems the code and keeps the plans' sign-ins. `onChange` runs once it is
 * saved.
 */
export function useDariConnect(
  org: string,
  config: DariLinkBrowserConfig | null | undefined,
  onChange?: () => Promise<void> | void,
) {
  const [connecting, setConnecting] = React.useState(false);
  const [error, setError] = React.useState("");
  const connect = () => {
    if (!config || connecting) return;
    setError("");
    setConnecting(true);
    const url = `/api/orgs/${encodeURIComponent(org)}/credentials/dari-link`;
    // Called straight from the click, so the browser lets Dari's popup open; the link token is
    // fetched once it has.
    DariLink.open(() =>
      evaluationRequest<{ gatewayUrl: string; linkToken: string }>(`${url}/token`, {}),
    )
      .then(async ({ code, codeVerifier }) => {
        await evaluationRequest(url, { code, ...(codeVerifier ? { codeVerifier } : {}) });
        await onChange?.();
      })
      .catch(async (cause) => {
        if (cause instanceof LinkError && cause.code === "popup_closed") return;
        if (cause instanceof LinkError && cause.code === "grant_revoked") {
          // Disconnected in the popup: the connection here no longer serves.
          setError("You disconnected SelfBench on Dari. Connect again to run on your plans.");
          try {
            await onChange?.();
          } catch {
            // The list shows the connection as revoked; one that fails to reload keeps this message.
          }
          return;
        }
        setError(
          cause instanceof LinkError && cause.code === "popup_blocked"
            ? "Your browser blocked the Dari window. Allow pop-ups for this site, then connect again."
            : cause instanceof Error
              ? cause.message
              : "Could not connect Dari.",
        );
      })
      .finally(() => setConnecting(false));
  };
  return { connecting, error, connect };
}
