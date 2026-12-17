import { Asterisk, SquareTerminal } from "lucide-react";
import React from "react";
import type { Account } from "../../../../src/gateway/subscriptions/accounts";
import { evaluationRequest } from "../evaluation/api";
import { ConfirmDialog } from "../primitives/ConfirmDialog";
import { Button, SectionHeader } from "../primitives/ui";
import { ConnectSubscription } from "./ConnectSubscription";

const providers = [
  { name: "Claude Code", kind: "anthropic_claude_code", icon: Asterisk },
  { name: "Codex", kind: "openai_codex", icon: SquareTerminal },
] as const;
type Provider = (typeof providers)[number];

function accountName(provider: Provider, accounts: Account[]) {
  const names = new Set(
    accounts.filter((a) => a.subscription === provider.kind).map((a) => a.name.toLowerCase()),
  );
  let name = names.size ? `Account ${names.size + 1}` : "Personal";
  for (let i = names.size + 2; names.has(name.toLowerCase()); i++) name = `Account ${i}`;
  return name;
}

export function PersonalSubscriptions({
  org,
  accounts,
  refresh,
}: {
  org: string;
  accounts: Account[];
  refresh: () => Promise<void>;
}) {
  const url = `/api/orgs/${encodeURIComponent(org)}/subscriptions`;
  const [adding, setAdding] = React.useState<Provider>();
  const [removing, setRemoving] = React.useState<Account>();
  async function remove(id: string) {
    try {
      await evaluationRequest(url, { remove: id });
      setRemoving(undefined);
    } finally {
      await refresh();
    }
  }
  return (
    <section className="min-w-0" aria-label="My Subscriptions">
      <SectionHeader
        title="My Subscriptions"
        description="Use these accounts for your own benchmark runs. Generation and judges need a shared credential."
      />
      <div className="space-y-4">
        {providers.map((provider) => {
          const { name, kind, icon: Icon } = provider;
          const rows = accounts.filter((a) => a.subscription === kind);
          const action = rows.length ? "Add Account" : "Connect";
          return (
            <div key={kind} className="panel">
              <div className="flex items-center justify-between gap-2 bg-foreground/[0.045] px-3 py-3 sm:px-4">
                <h3 className="flex items-center gap-2 text-[15px] font-medium sm:gap-3">
                  <Icon aria-hidden="true" className="size-5 shrink-0" />
                  {name}
                </h3>
                <Button
                  size="small"
                  className="w-28"
                  aria-label={rows.length ? `Add ${name} Account` : `Connect ${name}`}
                  onClick={() => setAdding(provider)}
                >
                  {action}
                </Button>
              </div>
              {rows.length > 0 && (
                <ul className="border-t divide-y divide-border ph-no-capture">
                  {rows.map((row) => (
                    <li
                      key={row.id}
                      className="flex min-h-12 items-center gap-2 pr-3 pl-6 sm:gap-3 sm:pr-4 sm:pl-12"
                    >
                      <span
                        className="size-1.5 shrink-0 rounded-full bg-brand"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1 truncate text-sm" title={row.name}>
                        {row.name}
                      </span>
                      <Button
                        size="small"
                        variant="ghost"
                        className="w-28 text-muted-foreground hover:text-destructive"
                        aria-label={`Disconnect ${name} · ${row.name}`}
                        onClick={() => setRemoving(row)}
                      >
                        Disconnect
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
      {adding && (
        <ConnectSubscription
          provider={adding.name}
          kind={adding.kind}
          initialName={accountName(adding, accounts)}
          url={url}
          close={() => setAdding(undefined)}
          refresh={refresh}
        />
      )}
      {removing && (
        <ConfirmDialog
          title="Disconnect Subscription"
          confirmLabel="Disconnect"
          busyLabel="Disconnecting…"
          failure="Unable to disconnect."
          onClose={() => setRemoving(undefined)}
          onConfirm={() => remove(removing.id)}
        >
          Disconnect {removing.name}? SelfBench will delete this saved sign-in. To revoke the
          session, sign out with the provider too.
        </ConfirmDialog>
      )}
    </section>
  );
}
