const HOSTED = "https://app.selfbench.dev";

/**
 * What someone pastes into their coding agent to set SelfBench up end to end. It only gets the
 * agent to `sbench guide`, whose steps ship with the CLI and so match its commands.
 */
export function agentPrompt(origin: string, org: string): string {
  const deployment = origin === HOSTED ? "" : ` --api-url ${origin}`;
  return `Set up SelfBench for this repository, from sign-in to first results.

1. Install the CLI (needs Node.js 22+):
   curl -fsSL https://raw.githubusercontent.com/mupt-ai/self-bench/main/scripts/install-cli.sh | sh

2. Print the setup guide and follow every step:
   sbench guide --org ${org}${deployment}

Only come to me to approve a sign-in, supply a missing key, or OK spending and tasks. Never print my keys.`;
}
