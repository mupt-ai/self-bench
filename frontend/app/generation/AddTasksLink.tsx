import { Plus } from "lucide-react";
import { Link } from "react-router";
import { buttonStyles } from "../../shared/ui/ui";
export function AddTasksLink({
  pages,
  custom,
  label,
  variant = "primary",
  disabled = false,
  search = "",
}: {
  pages: string;
  custom: boolean;
  label?: string;
  variant?: "primary" | "secondary";
  disabled?: boolean;
  search?: string;
}) {
  return (
    <Link
      className={buttonStyles[variant]}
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
