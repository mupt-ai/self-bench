import { apiOrigin } from "./api-client.js";
import { flag, parse } from "./args.js";

/**
 * `sbench guide`: what a coding agent needs to take someone from nothing to first results. The
 * app's setup prompt points here, so the steps always match the installed CLI's commands. The
 * prompt passes its workspace, and its deployment when that isn't the hosted app.
 */
export const guideText = (
  origin: string,
  { org, login = "sbench login" }: { org?: string; login?: string } = {},
) => `# SelfBench setup, for coding agents

You are setting up SelfBench for your user: it builds coding tasks from a repository's merged
pull requests, then runs models on them to compare accuracy and cost. App: ${origin}

Do the work yourself with sbench. Involve the user only where marked USER.
Every step is safe to re-run: check what exists first and skip what is done.
Output is JSON when piped. \`sbench COMMAND --help\` lists every flag.

Rules
- Ask before spending: once before generating tasks, once before running models.
- Never print a secret or ask for one in chat. Pass it with --value-env VAR or --value-stdin < FILE.
- If you find a key in the environment or a .env file, ask before using it.
- Don't approve tasks or publish results without the user's OK.

## 1. Sign in
${login === "sbench login" ? "  sbench whoami\nIf that fails, run" : "This machine isn't signed in to this deployment yet. Run"} \`${login}\` in the background and read its output.
USER: open the URL it prints, sign in with GitHub, and click Authorize. This also creates an account.
If their browser is on another machine, it ends on a 127.0.0.1 address that won't load. Ask for that
whole address and run \`curl 'ADDRESS'\` here while login is still waiting.
${org ? `Then work in their workspace:\n  sbench org use ${org}` : "If they belong to several workspaces, ask which one, then: sbench org use NAME"}

## 2. Connect the repository
  git remote get-url origin
  sbench repo list
  sbench repo connect OWNER/NAME
A shared workspace takes a private repository only once its GitHub organization is connected
(sbench workspace connect GITHUB_ORG). Every command below takes --repo OWNER/NAME.

## 3. Connect models and a sandbox
  sbench workspace credential list
  sbench run models --repo OWNER/NAME
In the second reply, managed.models and managed.sandbox say whether SelfBench supplies them.
Otherwise the workspace needs:
- To generate tasks: a model API key (openai, anthropic, or openrouter) or your own Codex subscription. A Claude subscription can't do this.
- To run models: that key, or the user's own Codex or Claude subscription.
- For both: one sandbox (e2b, modal, or daytona).

API keys and sandboxes (workspace admins only):
  sbench workspace credential add --kind openai --value-env OPENAI_API_KEY
  sbench workspace credential add --kind e2b --value-env E2B_API_KEY
  sbench workspace credential add --kind modal --token-id ak-... --value-env MODAL_TOKEN_SECRET
USER: if a key is missing, have them create it and save it to a file or variable you can read.
  OpenAI      https://platform.openai.com/api-keys
  Anthropic   https://console.anthropic.com/settings/keys
  OpenRouter  https://openrouter.ai/settings/keys
  E2B         https://e2b.dev/dashboard?tab=keys
  Modal       https://modal.com/settings/tokens

Subscriptions (optional; private to the user, with their plan's limits):
  sbench workspace credential connect codex
  sbench workspace credential connect claude
Each returns a URL and an attempt ID right away. Finish one before starting the other: a new
attempt replaces the last.
USER: approve at the URL. Codex asks for the code in the reply; Claude shows a code to give you.
  sbench workspace credential finish ATTEMPT                 (Codex: waits for approval)
  sbench workspace credential finish ATTEMPT --code 'CODE'   (Claude)

## 4. Generate tasks
USER: agree on how many. Suggest a first batch of 1 easy and 2 medium, and say that it bills their
model and sandbox accounts and can take hours.
  sbench repo batch create --repo OWNER/NAME --easy 1 --medium 2 \\
    --model-credential MODEL_KEY_ID --sandbox e2b --sandbox-credential SANDBOX_ID
Leave out --model-credential, or both sandbox flags, where SelfBench supplies them.
Check every few minutes; never start a second batch to check on the first:
  sbench repo batch show BATCH --repo OWNER/NAME
  sbench task list --repo OWNER/NAME

## 5. Review tasks
For each task in needs_review:
  sbench task pull RUN_ID/TASK_ID DIR --repo OWNER/NAME
Read the instruction and hidden tests. The tests should accept any correct solution, not one
implementation.
USER: show a short list with your verdict on each, and get their OK.
  sbench task approve RUN_ID/TASK_ID --repo OWNER/NAME
  sbench task reject RUN_ID/TASK_ID --repo OWNER/NAME --note "why"

## 6. Run models
USER: agree on two or three models from \`run models\` and say what it bills.
  sbench run create --repo OWNER/NAME --model MODEL_ID --harness pi --skip-completed \\
    --credential CREDENTIAL_ID --sandbox e2b --sandbox-credential SANDBOX_ID
A Codex subscription needs --harness codex, and a Claude one --harness claude-code. Use one
\`run create\` per credential. Follow it with:
  sbench run batch show BATCH_ID --repo OWNER/NAME

## 7. Report
  sbench results --repo OWNER/NAME
Tell the user which model did best, which is the best value, and how few tasks that rests on.
Link them to ${origin}/repos/OWNER/NAME/results
`;

export async function guideCommand(args: string[]): Promise<void> {
  const { values } = parse(args, { "api-url": { type: "string" } });
  const asked = flag(values, "api-url")?.replace(/\/$/, "");
  const current = apiOrigin().replace(/\/$/, "");
  const org = flag(values, "org");
  console.log(
    guideText(asked ?? current, {
      ...(org ? { org } : {}),
      ...(asked && asked !== current ? { login: `sbench login --api-url ${asked}` } : {}),
    }),
  );
}
