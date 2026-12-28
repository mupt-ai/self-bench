import { Plus } from "lucide-react";
import React from "react";
import { useNavigate } from "react-router";
import { Button, Notice, PageFrame, PageHeader } from "../../shared/ui/ui";
import { CardGridSkeleton } from "../primitives/LoadingSkeleton";
import { useDocumentTitle } from "../session";
import { AddScopeButton } from "../shell/ScopeCard";
import { useOrg } from "../shell/SiteLayout";
import { deleteGroup, type GroupList, type GroupView, groupRequest, groupsUrl } from "./api";
import { GroupCard } from "./GroupCard";
import { GroupDialog } from "./GroupDialog";
import { ReleaseTargets } from "./ReleaseTargets";

/**
 * The Release page, where everything the workspace publishes to selfbench.dev is released: its
 * groups of repositories (which exist only for releasing), its repositories, and its public and
 * custom benchmarks.
 */
export function ReleasePage() {
  const { org } = useOrg();
  const navigate = useNavigate();
  useDocumentTitle(`Release · ${org.login} · SelfBench`);
  const [list, setList] = React.useState<GroupList>();
  const [error, setError] = React.useState<string | null>(null);
  const [creating, setCreating] = React.useState(false);
  const load = React.useCallback(() => {
    groupRequest<GroupList>(groupsUrl(org.login)).then(setList, (cause: Error) =>
      setError(cause.message),
    );
  }, [org.login]);
  React.useEffect(() => {
    setList(undefined);
    setError(null);
    load();
  }, [load]);
  const remove = (group: GroupView) =>
    deleteGroup(org.login, group).then(
      (deleted) => deleted && load(),
      (cause: Error) => setError(cause.message),
    );
  return (
    <PageFrame>
      <PageHeader title="Release" description={<span>Publish results on selfbench.dev.</span>}>
        {/* The picker needs the repositories a group can hold, so New Group waits for them. */}
        <Button size="small" variant="primary" disabled={!list} onClick={() => setCreating(true)}>
          <Plus className="mr-1 h-4 w-4" aria-hidden="true" />
          New Group
        </Button>
      </PageHeader>
      {error && <Notice className="mb-4">{error}</Notice>}
      {list ? (
        <ul aria-label="Groups" className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {list.groups.map((group) => (
            <li key={group.slug}>
              <GroupCard group={group} onRemove={() => void remove(group)} />
            </li>
          ))}
          <li>
            <AddScopeButton label="New Group" onClick={() => setCreating(true)} />
          </li>
        </ul>
      ) : (
        !error && <CardGridSkeleton label="Loading Groups" />
      )}
      <ReleaseTargets />
      {creating && list && (
        <GroupDialog
          org={org.login}
          repositories={list.repositories}
          onClose={() => setCreating(false)}
          onSaved={(group) => navigate(`/groups/${group.slug}`)}
        />
      )}
    </PageFrame>
  );
}
