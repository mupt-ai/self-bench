import { formatAgo } from "../../shared/api/client";
import { GroupLogo } from "../../shared/components/GroupLogo";
import { ScopeCard } from "../shell/ScopeCard";
import type { GroupView } from "./api";

/** A repository group as a card on the Repositories page, opening its own pages. */
export function GroupCard({ group, onRemove }: { group: GroupView; onRemove(): void }) {
  return (
    <ScopeCard
      name={group.name}
      to={`/groups/${group.slug}`}
      icon={<GroupLogo logo={group.logo} size={20} />}
      // The member list gives way with an ellipsis, so the update time always shows.
      details={[
        <span key="members" className="min-w-0 truncate">
          {group.repositories.map((member) => member.fullName).join(", ")}
        </span>,
        <span key="updated" className="shrink-0">
          {`Updated ${formatAgo(group.updatedAt)}`}
        </span>,
      ]}
      stats={[
        { label: "Repositories", value: group.repositories.length },
        { label: "Tasks", value: group.tasks },
        {
          label: "Disconnected",
          value: group.repositories.filter((member) => !member.connected).length,
          attention: group.repositories.some((member) => !member.connected),
        },
      ]}
      removeLabel="Delete"
      onRemove={onRemove}
    />
  );
}
