import { ChevronDown } from "lucide-react";
import type { GenerationSettings } from "../../../../src/contracts/generation";
import type { CredentialInfo } from "../../../../src/db/credentials";
import type { CatalogModel } from "../../../../src/gateway/catalog";
import { AdvancedFields } from "./GenerationAdvancedFields";
import {
  defaultGenerationSettings,
  generationSelectionProblem,
  generationSettingsSummary,
} from "./generation-defaults";

export interface GenerationOptions {
  /** The run page's catalog: curated models and every model the gateways list. */
  models: CatalogModel[];
  sandboxes: string[];
  credentials: CredentialInfo[];
  available: boolean;
  localGeneration?: boolean;
  /** Which managed capabilities this deployment offers; they are independent keys. */
  managed?: { models: boolean; sandbox: boolean };
  billing?: { configured: boolean; eligible: boolean };
}

/**
 * Generation settings as one collapsible. The closed row names what will run; every field
 * lives inside. It opens itself while the current selection cannot be submitted yet
 * (for example, when this deployment offers nothing managed).
 */
export function GenerationFields({
  value,
  onChange,
  options,
  disabled,
}: {
  value: GenerationSettings;
  onChange: (value: GenerationSettings) => void;
  options: GenerationOptions | null;
  disabled: boolean;
}) {
  // Each managed option is gated by its own flag. Until options load nothing managed is
  // offered, so a bring-your-own-key deployment never shows managed access.
  const managed = options?.managed ?? { models: false, sandbox: false };
  const problem = options ? generationSelectionProblem(value, options) : undefined;
  const customized = value !== defaultGenerationSettings;
  const fields = <AdvancedFields {...{ value, onChange, options, managed }} />;
  return (
    <fieldset disabled={disabled} className="min-w-0 border-0 p-0">
      <details className="group" {...(problem !== undefined && !customized ? { open: true } : {})}>
        <summary className="flex cursor-pointer list-none items-start justify-between gap-3 [&::-webkit-details-marker]:hidden">
          <span className="min-w-0">
            <span className="block text-sm font-medium text-foreground">Generation</span>
            <span className="mt-1 block text-sm leading-6 text-muted-foreground group-open:hidden">
              {options
                ? generationSettingsSummary(value, options.models)
                : "Loading generation settings…"}
            </span>
          </span>
          <ChevronDown
            aria-hidden="true"
            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
          />
        </summary>
        <div className="mt-4">{fields}</div>
      </details>
    </fieldset>
  );
}
