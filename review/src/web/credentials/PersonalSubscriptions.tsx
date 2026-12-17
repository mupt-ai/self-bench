import { Plus } from "lucide-react";
import React from "react";
import { evaluationRequest } from "../evaluation/api";
import { ConfirmDialog } from "../primitives/ConfirmDialog";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { Button, controlStyles, fieldStyles, Notice, SectionHeader } from "../primitives/ui";

const providers = ["Claude Code", "Codex"] as const;
type Provider = (typeof providers)[number];
type Account = { provider: Provider; name: string; id: string };
export function PersonalSubscriptions({ org }: { org: string }) {
  const url = `/api/orgs/${encodeURIComponent(org)}/subscription-preview`;
  const [accounts, setAccounts] = React.useState<Account[]>();
  const [adding, setAdding] = React.useState<Provider>();
  const [removing, setRemoving] = React.useState<Account>();
  const [error, setError] = React.useState("");
  React.useEffect(() => {
    let live = true;
    evaluationRequest<Account[]>(url).then(
      (rows) => {
        if (live) setAccounts(rows);
      },
      () => {
        if (live) setError("Could not load subscriptions.");
      },
    );
    return () => {
      live = false;
    };
  }, [url]);
  async function update(body: object) {
    setAccounts(await evaluationRequest<Account[]>(url, body));
    setAdding(undefined);
    setRemoving(undefined);
  }
  return (
    <section aria-label="My Subscriptions">
      <SectionHeader title="My Subscriptions">
        <span className="text-xs text-brand">Preview · Simulated Accounts</span>
      </SectionHeader>
      {error ? (
        <Notice>{error}</Notice>
      ) : (
        <div className="panel divide-y divide-border">
          {providers.map((provider) => {
            const rows = accounts?.filter((a) => a.provider === provider) ?? [];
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
                    disabled={!accounts}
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
                      Disconnect
                    </Button>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}
      {adding && (
        <AddSubscription provider={adding} save={update} close={() => setAdding(undefined)} />
      )}
      {removing && (
        <ConfirmDialog
          title="Disconnect Subscription"
          confirmLabel="Disconnect"
          busyLabel="Disconnecting…"
          failure="Unable to disconnect."
          onClose={() => setRemoving(undefined)}
          onConfirm={() => update({ remove: removing.id })}
        >
          Disconnect {removing.provider} · {removing.name}? This removes only this preview account.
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
  save: (value: object) => Promise<void>;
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
            await save({ provider, name });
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
            This preview saves only a name. No provider sign-in or model access.
          </p>
          {error && <Notice>{error}</Notice>}
        </DialogBody>
        <DialogFooter>
          <Button disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
            Add Subscription
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
