import type { CredentialInfo } from "../../../../src/db/credentials";
import { ConfirmDialog } from "../primitives/ConfirmDialog";

export function DeleteCredentialDialog({
  credential,
  onDelete,
  onClose,
}: {
  credential: CredentialInfo;
  onDelete(): Promise<void>;
  onClose(): void;
}) {
  return (
    <ConfirmDialog
      title="Delete Credential"
      confirmLabel="Delete"
      busyLabel="Deleting…"
      failure="Could not delete credential"
      onConfirm={onDelete}
      onClose={onClose}
    >
      Delete <strong className="break-all text-foreground">{credential.name}</strong>? New runs
      won’t be able to use it.
    </ConfirmDialog>
  );
}
