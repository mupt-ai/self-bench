import { type AuthorizeOptions, DariLink } from "@mupt-ai/dari-gateway/link/client";
import { Plus } from "lucide-react";
import React from "react";
import type { CredentialInfo } from "../../../../src/db/credentials";
import { evaluationRequest } from "../evaluation/api";
import { ConfirmDialog } from "../primitives/ConfirmDialog";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { Button, controlStyles, fieldStyles, Notice, SectionHeader } from "../primitives/ui";

const providers = ["Claude Code", "Codex"] as const;
type Provider = (typeof providers)[number];
const kinds = { "Claude Code": "anthropic_claude_code", Codex: "openai_codex" } as const;
export function PersonalSubscriptions({
  org,
  accounts,
  refresh,
}: {
  org: string;
  accounts: CredentialInfo[];
  refresh: () => Promise<void>;
}) {
  const url = `/api/orgs/${encodeURIComponent(org)}/subscriptions`;
  const [adding, setAdding] = React.useState<Provider>();
  const [removing, setRemoving] = React.useState<CredentialInfo>();
  async function connect(name: string) {
    if (!adding) return;
    const kind = kinds[adding];
    const { state, code } = await DariLink.open(() =>
      evaluationRequest<AuthorizeOptions & { codeChallenge: string; state: string }>(url, {
        kind,
        name,
      }),
    );
    await evaluationRequest(url, { state, code });
    await refresh();
    setAdding(undefined);
  }
  async function remove(id: string) {
    try {
      await evaluationRequest(url, { remove: id });
      setRemoving(undefined);
    } finally {
      await refresh();
    }
  }
  return (
    <section aria-label="My Subscriptions">
      <SectionHeader title="My Subscriptions">
        <span className="text-xs text-brand">Only You · Test Gateway</span>
      </SectionHeader>

      <div className="panel divide-y divide-border">
        {providers.map((provider) => {
          const rows = accounts.filter((a) => a.subscription === kinds[provider]);
          return (
            <div key={provider} className="px-4 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-medium">
                    {provider} <span className="ml-1 text-xs text-faint">{rows.length}</span>
                  </h3>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {provider === "Codex" ? "ChatGPT" : "Claude"} subscriptions
                  </p>
                </div>
                <Button
                  size="small"
                  aria-label={`Add ${provider} Subscription`}
                  onClick={() => setAdding(provider)}
                >
                  <Plus className="size-4" />
                  Add Subscription
                </Button>
              </div>
              {rows.map((row) => (
                <div
                  key={row.id}
                  className="mt-3 flex items-center gap-3 border-t border-border pt-3 text-sm"
                >
                  <span title={row.name} className="min-w-0 flex-1 truncate">
                    {row.name}
                  </span>
                  <Button
                    size="small"
                    variant="ghost"
                    aria-label={`Disconnect ${provider} · ${row.name}`}
                    onClick={() => setRemoving(row)}
                  >
                    {row.revoking ? "Retry Disconnect" : "Disconnect"}
                  </Button>
                </div>
              ))}
            </div>
          );
        })}
      </div>
      {adding && (
        <AddSubscription provider={adding} save={connect} close={() => setAdding(undefined)} />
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
          Disconnect {removing.name}? Runs using this subscription will lose access. Other accounts
          will stay connected.
        </ConfirmDialog>
      )}
    </section>
  );
}
function AddSubscription({
  provider,
  save,
  close,
}: {
  provider: Provider;
  save: (name: string) => Promise<void>;
  close: () => void;
}) {
  const id = React.useId();
  const input = React.useRef<HTMLInputElement>(null);
  const [name, setName] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  return (
    <Dialog size="small" initialFocus={input} onDismiss={close} busy={busy} aria-labelledby={id}>
      <DialogHeader
        title={`Add ${provider} Subscription`}
        titleId={id}
        onClose={close}
        busy={busy}
      />
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy || !name.trim()) return;
          setBusy(true);
          try {
            await save(name.trim());
          } catch (e) {
            setBusy(false);
            setError(e instanceof Error ? e.message : "Unable to add subscription.");
          }
        }}
      >
        <DialogBody>
          <label className={fieldStyles}>
            Subscription Name
            <input
              className={controlStyles}
              placeholder="Personal or Work"
              ref={input}
              maxLength={48}
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <p className="text-sm text-muted-foreground">
            Approve one test account for benchmark runs. No real provider sign-in.
          </p>
          {error && <Notice>{error}</Notice>}
        </DialogBody>
        <DialogFooter>
          <Button disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
            {busy ? "Waiting for Approval…" : "Continue"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
