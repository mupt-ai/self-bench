import { Plus } from "lucide-react";
import { Link } from "react-router";
import { buttonStyles } from "../primitives/ui";
export function AddTasksLink({
  pages,
  custom,
  label,
  disabled = false,
  search = "",
}: {
  pages: string;
  custom: boolean;
  label?: string;
  disabled?: boolean;
  search?: string;
}) {
  return (
    <Link
      className={buttonStyles.primary}
      to={`${pages}/${custom ? "add-task" : "add-prs"}${search}`}
      onClick={(event) => {
        if (disabled) event.preventDefault();
      }}
      aria-disabled={disabled}
    >
      <Plus aria-hidden="true" />
      {label ?? (custom ? "Add Custom Task" : "Add PRs")}
    </Link>
  );
}
