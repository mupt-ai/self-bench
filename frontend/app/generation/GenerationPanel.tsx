import { GenerationFields } from "../../shared/generation/GenerationFields";
import { Button, Notice } from "../../shared/ui/ui";
import type { useGenerationSettings } from "./useGenerationSettings";

/**
 * The generation settings of a sheet, from `useGenerationSettings`: the collapsible fields once
 * the options have loaded, a retry notice when they could not load, and a loading line until then.
 */
export function GenerationPanel({
  generation: { settings, setSettings, options, error, reload },
  disabled,
}: {
  generation: ReturnType<typeof useGenerationSettings>;
  disabled: boolean;
}) {
  if (error)
    return (
      <Notice>
        {error} <Button onClick={reload}>Try Again</Button>
      </Notice>
    );
  if (!options)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading generation settings…
      </p>
    );
  return (
    <GenerationFields
      value={settings}
      onChange={setSettings}
      options={options}
      disabled={disabled}
    />
  );
}
