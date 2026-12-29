import { Plus } from "lucide-react";
import type React from "react";
import type { CredentialInfo } from "../../../src/db/credentials";
import { Button, SectionHeader } from "../../shared/ui/ui";
import { Skeleton } from "../primitives/LoadingSkeleton";
import { CredentialActions } from "./CredentialActions";
import { credentialAccess, credentialProvider } from "./credential-presentation";

export function CredentialGroup({
  title,
  credentials,
  loading,
  canManage,
  sandbox = false,
  addLabel = sandbox ? "Add Sandbox" : "Add Provider",
  onAdd,
  onEdit,
  onReplace,
  onDelete,
  detail,
}: {
  title: string;
  credentials: CredentialInfo[];
  loading: boolean;
  canManage: boolean;
  sandbox?: boolean;
  addLabel?: string;
  /** Adds one; left out where credentials of this group are no longer added here. */
  onAdd?(): void;
  /** Opens a credential's name and limits for editing. */
  onEdit?(credential: CredentialInfo): void;
  onReplace?(credential: CredentialInfo): void;
  onDelete(credential: CredentialInfo): void;
  /** More about a credential, under its row: a Dari connection's plans. */
  detail?(credential: CredentialInfo): React.ReactNode;
}) {
  return (
    <section className="min-w-0" aria-label={title}>
      <SectionHeader
        title={
          <>
            {title}
            {!loading && (
              <span className="ml-2 text-xs font-normal tabular-nums text-faint">
                {credentials.length}
              </span>
            )}
          </>
        }
      >
        {canManage && onAdd && (
          <Button size="small" onClick={onAdd}>
            <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
            {addLabel}
          </Button>
        )}
        {loading && <Skeleton className="h-8 w-28" />}
      </SectionHeader>
      {loading ? (
        <div role="status" aria-label={`Loading ${title}`} className="panel divide-y divide-border">
          {Array.from({ length: sandbox ? 2 : 3 }, (_, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: fixed, stateless loading placeholders.
            <div key={index} className="px-4 py-3.5">
              <Skeleton className="h-5 w-36 max-w-full" />
              <Skeleton className="mt-1 h-4 w-48 max-w-full" />
            </div>
          ))}
        </div>
      ) : credentials.length ? (
        <ul className="panel divide-y divide-border">
          {credentials.map((credential) => (
            <li key={credential.id}>
              <div className="flex items-center gap-4 px-4 py-3.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium" title={credential.name}>
                    {credential.name}
                  </p>
                  <p
                    className="mt-1 truncate text-xs text-muted-foreground"
                    title={credential.endpoint}
                  >
                    {credentialProvider(credential)} · {credentialAccess(credential)}
                    {credential.last4 && <> · Ends in {credential.last4}</>}
                    {credential.fingerprint && (
                      <>
                        {" "}
                        · Fingerprint <span className="font-mono">{credential.fingerprint}</span>
                      </>
                    )}
                    {credential.endpoint && <> · {credential.endpoint}</>}
                    {credential.maxSandboxes && <> · Up to {credential.maxSandboxes} at once</>}
                    {credential.maxBuilds && <> · Up to {credential.maxBuilds} builds at once</>}
                    {credential.maxTotalMemoryMb && (
                      <> · {credential.maxTotalMemoryMb / 1024} GiB total memory</>
                    )}
                    {credential.resourceLimits && (
                      <> · {resourceSummary(credential.resourceLimits)}</>
                    )}
                    {credential.models?.length && <> · {credential.models.join(", ")}</>}
                  </p>
                </div>
                {canManage && (
                  <CredentialActions
                    name={credential.name}
                    {...(onEdit ? { onEdit: () => onEdit(credential) } : {})}
                    {...(onReplace ? { onReplace: () => onReplace(credential) } : {})}
                    onDelete={() => onDelete(credential)}
                  />
                )}
              </div>
              {detail?.(credential)}
            </li>
          ))}
        </ul>
      ) : (
        <p className="panel px-4 py-6 text-sm text-muted-foreground">No credentials yet.</p>
      )}
    </section>
  );
}

/** A sandbox account's per-sandbox limits, as `8 CPUs, 16 GiB memory`. */
function resourceSummary(limits: NonNullable<CredentialInfo["resourceLimits"]>): string {
  const gib = (mib: number) => `${Number((mib / 1024).toFixed(1))} GiB`;
  return [
    limits.cpus !== undefined ? `${limits.cpus} CPUs` : "",
    limits.memoryMb !== undefined ? `${gib(limits.memoryMb)} memory` : "",
    limits.storageMb !== undefined ? `${gib(limits.storageMb)} storage` : "",
  ]
    .filter(Boolean)
    .join(", ");
}
