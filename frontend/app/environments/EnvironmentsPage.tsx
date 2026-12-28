import { ChevronRight, Plus } from "lucide-react";
import React from "react";
import { formatAgo } from "../../shared/api/client";
import { cn } from "../../shared/ui/cn";
import { Button, DataTable, EmptyState, Notice, PageContent, PageHeader } from "../../shared/ui/ui";
import { useRepoParams } from "../paths";
import { useDocumentTitle } from "../session";
import { useOrg } from "../shell/SiteLayout";
import { EnvironmentDetail, notStarted } from "./EnvironmentDetail";
import { EnvironmentDialog } from "./EnvironmentDialog";
import { type EnvironmentItem, listEnvironments } from "./environment-api";
import { ScriptSummary } from "./ScriptSummary";

const coverage = ({ tasks }: EnvironmentItem) =>
  [
    `${tasks.ready} of ${tasks.total} ready`,
    ...(tasks.checking ? [`${tasks.checking} checking`] : []),
    ...(tasks.failed ? [`${tasks.failed} failed`] : []),
  ].join(" · ");

/**
 * A repository's environments: scripts that change every approved task's files, such as no
 * AGENTS.md or a framework build, each task built and checked once. The Run page's Repo Variants
 * pick one to run every task as it built them, beside the tasks as they are.
 */
export function EnvironmentsPage() {
  const { org } = useOrg();
  const { owner = "", name = "" } = useRepoParams();
  const fullName = `${owner}/${name}`;
  useDocumentTitle(`Repo Variants · ${fullName} · SelfBench`);
  const [environments, setEnvironments] = React.useState<EnvironmentItem[]>();
  const [error, setError] = React.useState<string | null>(null);
  // Tasks a new environment could not start; kept apart from load errors, which reloads clear.
  const [unstarted, setUnstarted] = React.useState<string | null>(null);
  const [creating, setCreating] = React.useState(false);
  const [open, setOpen] = React.useState<number | null>(null);
  const [refresh, setRefresh] = React.useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `refresh` reloads after a change.
  React.useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const found = await listEnvironments(org.login, fullName);
        if (stopped) return;
        setEnvironments(found);
        setError(null);
        // Builds settle on their own; follow them while any task is still being checked.
        if (found.some((environment) => environment.tasks.checking > 0))
          timer = setTimeout(() => void load(), 5_000);
      } catch (cause) {
        if (!stopped) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [org.login, fullName, refresh]);

  const changed = () => setRefresh((count) => count + 1);
  return (
    <PageContent>
      <PageHeader
        className="mb-6"
        title="Repo Variants"
        description="Change every task's files once, then compare runs with and without the change."
      >
        <Button
          variant="primary"
          size="small"
          onClick={() => {
            setUnstarted(null);
            setCreating(true);
          }}
        >
          <Plus className="size-4" aria-hidden="true" />
          New Variant
        </Button>
      </PageHeader>
      {error && <Notice className="mb-5">{error}</Notice>}
      {unstarted && <Notice className="mb-5">{unstarted}</Notice>}
      {!environments ? (
        !error && (
          <p role="status" className="text-sm text-muted-foreground">
            Loading repo variants…
          </p>
        )
      ) : environments.length === 0 ? (
        <EmptyState title="No Repo Variants Yet">
          Remove AGENTS.md, add a docs block, or swap a package build for every approved task. Then
          pick it under Repo Variants on the Run page.
        </EmptyState>
      ) : (
        <DataTable>
          <thead>
            <tr>
              <th className="w-8" aria-label="Details" />
              <th>Repo Variant</th>
              <th>Tasks</th>
              <th className="text-right">Created</th>
            </tr>
          </thead>
          <tbody>
            {environments.map((environment) => (
              <EnvironmentRow
                key={environment.id}
                org={org.login}
                fullName={fullName}
                environment={environment}
                open={open === environment.id}
                onToggle={() => setOpen(open === environment.id ? null : environment.id)}
                onChanged={changed}
              />
            ))}
          </tbody>
        </DataTable>
      )}
      {creating && (
        <EnvironmentDialog
          org={org.login}
          fullName={fullName}
          onClose={() => setCreating(false)}
          onCreated={({ environment, failures }) => {
            setCreating(false);
            setOpen(environment.id);
            setUnstarted(notStarted(failures));
            changed();
          }}
        />
      )}
    </PageContent>
  );
}

function EnvironmentRow({
  org,
  fullName,
  environment,
  open,
  onToggle,
  onChanged,
}: {
  org: string;
  fullName: string;
  environment: EnvironmentItem;
  open: boolean;
  onToggle: () => void;
  onChanged: () => void;
}) {
  return (
    <>
      <tr className="cursor-pointer" onClick={onToggle}>
        <td>
          <ChevronRight
            aria-hidden="true"
            className={cn("size-4 text-faint transition-transform", open && "rotate-90")}
          />
        </td>
        <td>
          <span className="block font-medium">{environment.name}</span>
          <span className="mt-1 block text-xs">
            {environment.docsArchiveSha256 ? (
              <span className="text-muted-foreground">Documentation Snapshot</span>
            ) : (
              <ScriptSummary
                {...(environment.script !== undefined ? { script: environment.script } : {})}
              />
            )}
          </span>
        </td>
        <td className="whitespace-nowrap tabular-nums">{coverage(environment)}</td>
        <td className="text-right whitespace-nowrap text-muted-foreground">
          {[environment.createdBy, formatAgo(environment.createdAt)].filter(Boolean).join(" · ")}
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={4} className="bg-background">
            <EnvironmentDetail
              org={org}
              fullName={fullName}
              environment={environment}
              onChanged={onChanged}
            />
          </td>
        </tr>
      )}
    </>
  );
}
