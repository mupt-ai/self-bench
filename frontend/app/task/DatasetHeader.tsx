import { GitBranch, LockKeyhole } from "lucide-react";
import type { ReactNode } from "react";
import type { ConnectedRepo } from "../../shared/api/client";
import { PageHeader } from "../../shared/ui/ui";

export type DatasetRepository = Pick<ConnectedRepo, "defaultBranch" | "private">;

export function DatasetHeader({
  repo,
  children,
}: {
  repo: DatasetRepository | null | undefined;
  children: ReactNode;
}) {
  return (
    <PageHeader
      title="Dataset"
      className="max-sm:flex-col max-sm:items-start"
      description={
        repo && (
          <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <span className="inline-flex items-center gap-1.5">
              <GitBranch className="size-3.5" aria-hidden="true" />
              <span className="font-mono">{repo.defaultBranch}</span>
            </span>
            {repo.private && (
              <span className="inline-flex items-center gap-1.5">
                <LockKeyhole className="size-3.5" aria-hidden="true" />
                Private
              </span>
            )}
          </span>
        )
      }
    >
      {children}
    </PageHeader>
  );
}
