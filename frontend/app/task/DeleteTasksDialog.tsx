import type { TaskItem } from "../../shared/api/client";
import { ConfirmDialog } from "../primitives/ConfirmDialog";

export function DeleteTasksDialog({
  tasks,
  onCancel,
  onConfirm,
}: {
  tasks: readonly TaskItem[];
  onCancel(): void;
  /** Deletes the tasks; the dialog stays busy until it settles and the caller then closes it. */
  onConfirm(): Promise<void>;
}) {
  const single = tasks.length === 1;
  return (
    <ConfirmDialog
      title={single ? "Delete Task?" : `Delete ${tasks.length} Tasks?`}
      confirmLabel={single ? "Delete Task" : "Delete Tasks"}
      busyLabel="Deleting…"
      failure="Could not delete the tasks."
      onConfirm={onConfirm}
      onClose={onCancel}
    >
      {single
        ? `Remove “${tasks[0]?.title ?? tasks[0]?.taskId}” from this dataset?`
        : `Remove these ${tasks.length} selected tasks from this dataset?`}{" "}
      They will stay removed after sync. Historical results and artifacts are kept.
    </ConfirmDialog>
  );
}
