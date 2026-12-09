import { ConfirmDialog } from "../primitives/ConfirmDialog";
import type { ApiKey } from "./api-keys";

export function RevokeApiKeyDialog({
  apiKey,
  onRevoke,
  onClose,
}: {
  apiKey: ApiKey;
  onRevoke(): Promise<void>;
  onClose(): void;
}) {
  return (
    <ConfirmDialog
      title="Revoke API Key"
      confirmLabel="Revoke"
      busyLabel="Revoking…"
      failure="Could not revoke the key"
      onConfirm={onRevoke}
      onClose={onClose}
    >
      Revoke <strong className="break-all text-foreground">{apiKey.name}</strong> (
      <code className="font-mono">{apiKey.prefix}…</code>)? Requests using it will stop working
      immediately.
    </ConfirmDialog>
  );
}
