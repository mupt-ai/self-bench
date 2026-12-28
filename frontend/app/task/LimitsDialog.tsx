import React from "react";
import type { TaskLimitsReply } from "../../../src/contracts/task-limits";
import type { TaskItem } from "../../shared/api/client";
import { cn } from "../../shared/ui/cn";
import { Button, controlStyles, Input, Notice } from "../../shared/ui/ui";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "../primitives/Dialog";
import { Failures, Field } from "./LimitsFields";
import { fetchLimits, saveLimits } from "./limits-api";
import {
  bounds,
  changesOf,
  type Draft,
  differs,
  type HostField,
  type NumberField,
  problem,
  shared,
} from "./limits-form";
import { forgetTaskFiles } from "./site-source";

const NUMBERS: { field: NumberField; label: string; unit?: string; hint: string }[] = [
  { field: "cpus", label: "CPUs", hint: "For the agent's sandbox and the tests' sandbox each." },
  {
    field: "memoryMb",
    label: "Memory",
    unit: "GB",
    hint: "For the agent's sandbox and the tests' sandbox each. A run is refused if its sandbox account allows less.",
  },
  {
    field: "storageMb",
    label: "Disk",
    unit: "GB",
    hint: "For the agent's sandbox and the tests' sandbox each. E2B and Modal set their own.",
  },
  {
    field: "agentMinutes",
    label: "Agent Time",
    unit: "Minutes",
    hint: "How long the agent may work before it is stopped and graded on what it left.",
  },
  {
    field: "testMinutes",
    label: "Test Time",
    unit: "Minutes",
    hint: "How long all the tests may take together. A trial whose tests run past it fails.",
  },
];
const HOSTS: { field: HostField; label: string; hint: string }[] = [
  {
    field: "agentHosts",
    label: "Sites the Agent Can Reach",
    hint: "One per line. The agent can always reach the model being tested. Anything listed here is somewhere it could find the solution.",
  },
  {
    field: "testHosts",
    label: "Sites Tests Can Reach",
    hint: "One per line. The agent's code runs during the tests too, so leave out any site that holds the solution, such as github.com.",
  },
];

const count = (tasks: number) => `${tasks} task${tasks === 1 ? "" : "s"}`;

/** Changes the limits in the task.toml of one task, or of several at once. */
export function LimitsDialog({
  org,
  fullName,
  tasks,
  onClose,
  onSaved,
}: {
  org: string;
  fullName: string;
  tasks: readonly TaskItem[];
  onClose(): void;
  onSaved?(): void;
}) {
  const [replies, setReplies] = React.useState<TaskLimitsReply[]>();
  const [draft, setDraft] = React.useState<Draft>({});
  const [error, setError] = React.useState<string>();
  const [failed, setFailed] = React.useState<{ taskId: string; error: string }[]>([]);
  const [saved, setSaved] = React.useState<number>();
  const [busy, setBusy] = React.useState(false);
  const close = React.useRef<HTMLButtonElement>(null);
  const ids = React.useId();
  // The tasks it was opened for: the page behind it goes on refreshing its own.
  const [opened] = React.useState(tasks);
  React.useEffect(() => {
    let live = true;
    fetchLimits(org, fullName, opened).then(
      (found) => live && setReplies(found),
      (cause: Error) => live && setError(cause.message),
    );
    return () => {
      live = false;
    };
  }, [org, fullName, opened]);

  const readable = (replies ?? []).flatMap((reply) => ("limits" in reply ? [reply] : []));
  const unreadable = (replies ?? []).flatMap((reply) => ("error" in reply ? [reply] : []));
  const limits = readable.map((task) => task.limits);
  const fields = [...NUMBERS, ...HOSTS].map(({ field }) => field);
  const problems = fields.map((field) => problem(field, draft[field]));
  const valid = problems.every((each) => each === undefined);
  const changes = valid ? changesOf(draft) : {};
  const changing = readable.filter((task) => differs(task.limits, changes));
  const ready = replies !== undefined && valid && changing.length > 0 && !busy;

  /** A field put back to what every task has, or emptied where they differ, is untouched again. */
  const type = (field: NumberField | HostField, text: string) => {
    setSaved(undefined);
    setDraft(({ [field]: _, ...rest }) => {
      const all = shared(field, limits);
      return text === (all ?? "") ? rest : { ...rest, [field]: text };
    });
  };
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const results = await saveLimits(org, fullName, changing, changes);
      const refused = results.flatMap((each) => ("error" in each ? [each] : []));
      forgetTaskFiles();
      onSaved?.();
      if (refused.length === 0 && opened.length === 1) return onClose();
      setFailed(refused);
      setSaved(results.length - refused.length);
      setReplies(await fetchLimits(org, fullName, opened));
      setDraft({});
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the limits");
    } finally {
      setBusy(false);
    }
  };

  const [only] = opened;
  return (
    <Dialog
      initialFocus={close}
      onDismiss={onClose}
      busy={busy}
      size="large"
      aria-labelledby={`${ids}-title`}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) void save();
        }}
      >
        <DialogHeader
          title={opened.length === 1 ? "Edit Limits" : `Edit Limits of ${opened.length} Tasks`}
          description={
            <span className={opened.length === 1 ? "font-mono" : undefined}>
              {opened.length === 1
                ? only?.taskId
                : "Only the fields you change are saved. The rest stay as each task has them."}
            </span>
          }
          titleId={`${ids}-title`}
          onClose={onClose}
          closeRef={close}
          busy={busy}
        />
        <DialogBody>
          {!replies && !error && (
            <p className="text-sm text-muted-foreground" role="status">
              Loading…
            </p>
          )}
          {unreadable.length > 0 && <Failures title="These can't be edited:" tasks={unreadable} />}
          {readable.length > 0 && (
            <>
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
                {NUMBERS.map(({ field, label, unit, hint }) => {
                  const name = unit ? `${label} (${unit})` : label;
                  const all = shared(field, limits);
                  return (
                    <Field key={field} name={name} hint={hint} issue={problem(field, draft[field])}>
                      <Input
                        type="number"
                        aria-label={name}
                        aria-invalid={problem(field, draft[field]) !== undefined}
                        {...bounds(field)}
                        disabled={busy}
                        placeholder={all === undefined ? "Mixed" : undefined}
                        value={draft[field] ?? all ?? ""}
                        onChange={(event) => type(field, event.target.value)}
                      />
                    </Field>
                  );
                })}
              </div>
              {HOSTS.map(({ field, label, hint }) => {
                const all = shared(field, limits);
                const mixed = all === undefined && draft[field] === undefined;
                return (
                  <Field
                    key={field}
                    name={label}
                    hint={hint}
                    issue={problem(field, draft[field])}
                    action={
                      mixed && (
                        <Button
                          size="small"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => setDraft((current) => ({ ...current, [field]: "" }))}
                        >
                          Remove All
                        </Button>
                      )
                    }
                  >
                    <textarea
                      aria-label={label}
                      aria-invalid={problem(field, draft[field]) !== undefined}
                      rows={3}
                      className={cn(controlStyles, "h-auto resize-y py-2 font-mono")}
                      disabled={busy}
                      placeholder={mixed ? "Mixed" : "None"}
                      spellCheck={false}
                      value={draft[field] ?? all ?? ""}
                      onChange={(event) => type(field, event.target.value)}
                    />
                  </Field>
                );
              })}
            </>
          )}
          {error && <Notice>{error}</Notice>}
          {saved !== undefined && (
            <Notice tone="success">
              Changed {count(saved)}. New runs and re-grades use the new limits.
            </Notice>
          )}
          {failed.length > 0 && <Failures title="These were not changed:" tasks={failed} />}
        </DialogBody>
        <DialogFooter>
          {changing.length > 0 && valid && (
            <span className="mr-auto text-xs text-muted-foreground" role="status">
              Changes{" "}
              {opened.length === 1 ? "this task" : `${changing.length} of ${count(opened.length)}`}
            </span>
          )}
          <Button disabled={busy} onClick={onClose}>
            {saved === undefined ? "Cancel" : "Done"}
          </Button>
          <Button type="submit" variant="primary" disabled={!ready}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
