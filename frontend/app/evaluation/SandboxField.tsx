import { fieldStyles, Select } from "../../shared/ui/ui";

/**
 * The "Sandbox" select of the dialogs that run tasks again, one option per sandbox the run may use
 * (see `retrySandboxes`). Nothing is selected until the run's own sandbox, or another, is chosen.
 */
export function SandboxField({
  id,
  value,
  choices,
  disabled,
  onChange,
}: {
  id: string;
  value: string;
  choices: readonly { id: string; label: string }[];
  disabled: boolean;
  onChange(id: string): void;
}) {
  return (
    <label className={fieldStyles} htmlFor={id}>
      Sandbox
      <Select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="" disabled>
          {choices.length ? "Select Sandbox" : "No Sandbox Credentials"}
        </option>
        {choices.map((choice) => (
          <option key={choice.id} value={choice.id}>
            {choice.label}
          </option>
        ))}
      </Select>
    </label>
  );
}
