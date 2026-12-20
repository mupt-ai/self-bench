import { requestJson } from "./api-client.js";
import { flag, org, parse, positional, type Values } from "./args.js";
import { addCredential, savedLine } from "./credential-add.js";
import { print, table } from "./output.js";

const FLAGS = {
  kind: { type: "string" },
  name: { type: "string" },
  "value-env": { type: "string" },
  "value-stdin": { type: "boolean", default: false },
  "token-id": { type: "string" },
  "team-id": { type: "string" },
  "project-id": { type: "string" },
  endpoint: { type: "string" },
} as const;

const basePath = (values: Values) => `/api/orgs/${encodeURIComponent(org(values))}/credentials`;

/** `credential list|add|rename|remove`: the workspace's saved keys. */
export async function credentialCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  const { values, positionals } = parse(rest, FLAGS);
  const base = basePath(values);
  switch (action) {
    case "list": {
      const reply = await requestJson(base);
      type Row = { id: string; name: string; kind: string; auth: string; subscription?: string };
      // Your own private accounts follow, when the key may run them (Use My Subscriptions).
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
    case "add": {
      const saved = await addCredential(base, values);
      return print(values, saved, () => {
        savedLine(saved);
        return `Use it with --credential ${String(saved.id)}.`;
      });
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
    default:
      throw new Error(
        "usage: sbench workspace credential list|add | workspace credential rename|remove ID",
      );
  }
}
