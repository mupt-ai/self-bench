import { readFileSync } from "node:fs";
import { type AccountLimits, windowLabel } from "../../gateway/subscriptions/limits.js";
import { ApiResponseError, requestJson } from "./api-client.js";
import { flag, org, parse, positional, type Values } from "./args.js";
import { addCredential, credentialLimits, savedLine } from "./credential-add.js";
import { print, table } from "./output.js";
import {
  connectSubscription,
  disconnectSubscription,
  finishSubscription,
} from "./subscriptions.js";

const FLAGS = {
  kind: { type: "string" },
  name: { type: "string" },
  "value-file": { type: "string" },
  "value-env": { type: "string" },
  "value-stdin": { type: "boolean", default: false },
  "token-id": { type: "string" },
  "team-id": { type: "string" },
  "project-id": { type: "string" },
  "max-sandboxes": { type: "string" },
  "max-builds": { type: "string" },
  "max-total-memory-gb": { type: "string" },
  endpoint: { type: "string" },
  code: { type: "string" },
} as const;

const basePath = (values: Values) => `/api/orgs/${encodeURIComponent(org(values))}/credentials`;

/** A row per limit; an account without one still shows, with why. */
function limitsTable(accounts: AccountLimits[]): string {
  const rows = accounts.flatMap(({ name, subscription, limits, error }) => {
    const account = { name, plan: subscription, limit: "", used: "", resets: "" };
    if (!limits.length) return [{ ...account, limit: error ?? "none reported" }];
    return limits.map((window) => ({
      ...account,
      limit: windowLabel(window.minutes, window.modelFamily),
      used: `${Math.round(window.utilization * 100)}%`,
      resets: new Date(window.resetsAt).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
    }));
  });
  return table(rows, [
    ["NAME", (row) => row.name],
    ["PLAN", (row) => row.plan],
    ["LIMIT", (row) => row.limit],
    ["USED", (row) => row.used],
    ["RESETS", (row) => row.resets],
  ]);
}

/** `credential list|limits|add|upload|limit|rename|remove|connect|finish|disconnect`: the workspace's saved keys and your accounts. */
export async function credentialCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (action === "upload") {
    const { values, positionals } = parse(rest, {
      file: { type: "string" },
      stdin: { type: "boolean" },
    });
    const file = flag(values, "file");
    const fromFile = file !== undefined;
    const fromStdin = values.stdin === true;
    if (positionals.length || fromFile === fromStdin || (fromFile && !file))
      throw new Error("Choose --file PATH or --stdin for one credential JSON object.");
    const base = basePath(values);
    let body: unknown;
    try {
      body = JSON.parse(readFileSync(fromFile ? file : 0, "utf8"));
    } catch {
      throw new Error("Could not read the credential JSON. Check the input and file permissions.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new Error("Expected one credential JSON object.");
    const saved = await requestJson(base, "POST", body).catch((error: unknown) => {
      const status = error instanceof ApiResponseError ? ` (HTTP ${error.status})` : "";
      throw new Error(`Credential upload failed${status}. Check the fields and workspace access.`);
    });
    const { id } = saved;
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id))
      throw new Error("Missing credential ID. Check the saved credentials before retrying.");
    return print(values, { id }, () => `Connected credential ${id}.`);
  }
  const { values, positionals } = parse(rest, FLAGS);
  const base = basePath(values);
  const subscriptions = base.replace(/credentials$/, "subscriptions");
  switch (action) {
    case "list": {
      const reply = await requestJson(base);
      type Row = { id: string; name: string; kind: string; auth: string; subscription?: string };
      // Your own private accounts follow, when the key may run them.
      const rows = [
        ...(reply.credentials as Row[]),
        ...((reply.privateAccounts as Row[] | undefined) ?? []),
      ];
      return print(values, reply, () =>
        table(rows, [
          ["ID", (entry) => entry.id],
          ["NAME", (entry) => entry.name],
          ["KIND", (entry) => entry.subscription ?? entry.kind],
          ["AUTH", (entry) => (entry.subscription ? "private" : entry.auth)],
        ]),
      );
    }
    case "limits": {
      const reply = await requestJson(`${subscriptions}/limits`);
      return print(values, reply, () => limitsTable(reply.accounts as AccountLimits[]));
    }
    case "add": {
      const saved = await addCredential(base, values);
      return print(values, saved, () => {
        savedLine(saved);
        return `Use it with --credential ${String(saved.id)}.`;
      });
    }
    case "limit": {
      const id = encodeURIComponent(positional(positionals, 0, "credential ID"));
      const limits = credentialLimits(values, true);
      if (!Object.keys(limits).length) throw new Error("Pass at least one credential limit");
      return print(values, await requestJson(`${base}/${id}/update`, "POST", limits));
    }
    case "rename": {
      const id = encodeURIComponent(positional(positionals, 0, "credential ID"));
      const name = flag(values, "name") ?? positional(positionals, 1, "NAME");
      return print(values, await requestJson(`${base}/${id}/update`, "POST", { name }));
    }
    case "remove": {
      const id = encodeURIComponent(positional(positionals, 0, "credential ID"));
      return print(values, await requestJson(`${base}/${id}/delete`, "POST"), () => "Removed.");
    }
    case "connect":
      return await connectSubscription(subscriptions, values, positionals);
    case "finish":
      return await finishSubscription(subscriptions, values, positionals);
    case "disconnect":
      return await disconnectSubscription(subscriptions, values, positionals);
    default:
      throw new Error(
        "usage: sbench workspace credential list|limits|add|upload | workspace credential limit|rename|remove ID | workspace credential connect codex|claude | workspace credential finish ATTEMPT | workspace credential disconnect ID",
      );
  }
}
