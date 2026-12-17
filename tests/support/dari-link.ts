import { startStubGateway } from "@mupt-ai/dari-gateway/self_host/stub_gateway";
import type { CredentialInfo } from "../../src/db/credentials.js";
import { dariLinkGrants } from "../../src/gateway/dari-link/link.js";
import { evaluationServer } from "./evaluation-fixture.js";
import { memoryVault } from "./evaluation-vault.js";

export const CLAUDE = "anthropic/claude-sonnet-5-5";
export const GPT = "openai/gpt-6.1-sol";
const CREDENTIALS = "/api/orgs/avyay/credentials";

type LinkPlanKind = "anthropic_claude_code" | "openai_codex";

/**
 * Dari's stub gateway on stand-in plans (a Claude plan and a ChatGPT plan, an OpenRouter key: no
 * subscription, no paid call), and SelfBench's API with the stub's registered app as its Dari Link,
 * sharing the plans kept by Dari.
 */
export async function startDariLink(
  options: { selfHosted?: boolean; linkPlans?: LinkPlanKind[]; models?: string[] } = {},
) {
  const dari = await startStubGateway({
    linkPlans: options.linkPlans ?? ["anthropic_claude_code", "openai_codex"],
    keys: options.selfHosted ? ["openai"] : ["openrouter"],
    models: options.models ?? [CLAUDE, GPT],
    redirectUri: "https://selfbench.test/api/dari-link/callback",
  });
  const app = options.selfHosted ? { ...dari.app, selfHosted: true } : dari.app;
  const vault = memoryVault();
  const server = await evaluationServer(vault, { dariLinkApp: app });
  const [org] = await server.users.orgsFor(server.user.id);
  if (!org) throw new Error("Missing test org");

  /**
   * Connect with Dari as the browser does: a link token from SelfBench, the user approves in the
   * popup, the page posts the code.
   */
  async function connect(approve: { credentialIds?: string[] } = {}) {
    const token = await server.request(`${CREDENTIALS}/dari-link/token`, {
      method: "POST",
      body: "{}",
    });
    if (token.status !== 200) throw new Error(`No link token: ${await token.text()}`);
    const { gatewayUrl, linkToken } = (await token.json()) as {
      gatewayUrl: string;
      linkToken: string;
    };
    const { message } = await dari.approve(
      `${gatewayUrl}/v1/link/authorize?link_token=${encodeURIComponent(linkToken)}&response_mode=web_message`,
      approve,
    );
    if (!message.code) throw new Error(`Not approved: ${JSON.stringify(message)}`);
    return server.request(`${CREDENTIALS}/dari-link`, {
      method: "POST",
      body: JSON.stringify({ code: message.code }),
    });
  }
  const list = async () =>
    (await (await server.request(CREDENTIALS)).json()) as {
      credentials: CredentialInfo[];
      dariLink: unknown;
    };
  const remove = (id: string) =>
    server.request(`${CREDENTIALS}/${id}/delete`, { method: "POST", body: "{}" });

  // Inspect what the installed SDK sends to the stub, not the inputs to its helpers.
  function observeRequests(inspect: (request: Request) => Promise<void> | void) {
    return dariLinkGrants(vault.credentials, {
      ...app,
      fetch: (async (input, init) => {
        await inspect(new Request(input, init));
        return fetch(input, init);
      }) as typeof fetch,
    });
  }

  return {
    observeRequests,
    dari,
    app,
    vault,
    server,
    orgId: org.id,
    grants: dariLinkGrants(vault.credentials, app),
    connect,
    list,
    remove,
  };
}
