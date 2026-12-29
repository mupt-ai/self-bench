import type { Account, plans } from "../../gateway/subscriptions/accounts.js";
import { requestJson } from "./api-client.js";
import { flag, positional, type Values } from "./args.js";
import { openBrowser } from "./browser.js";
import { print } from "./output.js";
import { ask, Cancelled, interactive, step } from "./tui.js";

type Kind = (typeof plans)[number];
type Attempt = {
  attempt: string;
  authorization: { url: string; expiresAt: string } & (
    | { type: "device_code"; code: string; interval: number }
    | { type: "authorization_code" }
  );
};
type Outcome = { status: "pending"; retryAfter: number } | { status: "connected" | "expired" };

const PLANS: Record<string, { kind: Kind; label: string }> = {
  codex: { kind: "openai_codex", label: "Codex" },
  claude: { kind: "anthropic_claude_code", label: "Claude Code" },
};

/**
 * `credential connect codex|claude`: starts a sign-in to your own subscription. On a terminal it
 * then waits for it; otherwise it returns at once with the link to approve and the command that
 * finishes, since a command an agent is still running can't show its output to anyone.
 */
export async function connectSubscription(base: string, values: Values, positionals: string[]) {
  const plan = PLANS[positional(positionals, 0, "codex or claude")];
  if (!plan)
    throw new Error("usage: sbench workspace credential connect codex|claude [--name NAME]");
  const accounts = (await requestJson(base)) as unknown as Account[];
  const taken = new Set(
    accounts.filter((a) => a.subscription === plan.kind).map((a) => a.name.toLowerCase()),
  );
  let name = flag(values, "name") ?? plan.label;
  if (flag(values, "name") && taken.has(name.toLowerCase()))
    throw new Error(`you already have a ${plan.label} account named ${name}; pass another --name`);
  for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${plan.label} ${n}`;
  const started = (await requestJson(base, "POST", {
    kind: plan.kind,
    name,
  })) as unknown as Attempt;
  const { attempt, authorization } = started;
  const device = authorization.type === "device_code";
  if (!interactive()) {
    const finish = `sbench workspace credential finish ${attempt}`;
    return print(values, {
      ...started,
      name,
      next: device
        ? `Have the user open the URL and enter the code ${authorization.code}, then run: ${finish}`
        : `Have the user open the URL, approve, and give you the code Claude shows, then run: ${finish} --code 'CODE'`,
    });
  }
  const opened = openBrowser(authorization.url);
  console.error(`${opened ? "Opened" : "Open"} this URL to approve:\n${authorization.url}`);
  if (device) {
    console.error(`Enter this code: ${authorization.code}`);
    await approved(base, attempt);
  } else {
    const code = await ask(`Connect ${plan.label}`, "Paste the code Claude shows", {
      secret: true,
      submit: async (value) => redeem(base, attempt, value),
    });
    if (!code) {
      await requestJson(base, "POST", { cancel: attempt });
      throw new Cancelled();
    }
  }
  step(`Connected ${name}`);
}

/** `credential finish ATTEMPT`: redeems Claude's `--code`, or waits until Codex is approved. */
export async function finishSubscription(base: string, values: Values, positionals: string[]) {
  const attempt = positional(positionals, 0, "ATTEMPT");
  const code = flag(values, "code");
  if (code) await redeem(base, attempt, code);
  else await approved(base, attempt);
  print(values, { status: "connected", id: attempt }, () => `Connected ${attempt}.`);
}

/** `credential disconnect ID`: forgets one of your own accounts. */
export async function disconnectSubscription(base: string, values: Values, positionals: string[]) {
  const id = positional(positionals, 0, "account ID");
  print(values, await requestJson(base, "POST", { remove: id }), () => "Disconnected.");
}

function connected(outcome: Outcome): boolean {
  if (outcome.status === "expired")
    throw new Error("the sign-in expired; run credential connect again");
  return outcome.status === "connected";
}

async function redeem(base: string, attempt: string, code: string): Promise<void> {
  const outcome = (await requestJson(base, "POST", { attempt, code: code.trim() })) as Outcome;
  if (!connected(outcome))
    throw new Error("the sign-in isn't finished yet; submit the code again in a few seconds");
}

/** The server ends an attempt by its own deadline, so this always stops. */
async function approved(base: string, attempt: string): Promise<void> {
  for (;;) {
    const outcome = (await requestJson(base, "POST", { attempt })) as Outcome;
    if (connected(outcome)) return;
    const wait = outcome.status === "pending" ? outcome.retryAfter : 5;
    await new Promise((resolve) => setTimeout(resolve, wait * 1000));
  }
}
