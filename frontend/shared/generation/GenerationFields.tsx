import { ChevronDown } from "lucide-react";
import { useEffect, useRef } from "react";
import type { GenerationSettings } from "../../../src/contracts/generation";
import type { CredentialInfo } from "../../../src/db/credentials";
import type { CatalogModel } from "../../../src/gateway/catalog";
import { Button } from "../ui/ui";
import { AdvancedFields } from "./GenerationAdvancedFields";
import { generationSelectionProblem, generationSettingsSummary } from "./generation-defaults";

export interface GenerationOptions {
  /** The run page's catalog: curated models and every model the gateways list. */
  models: CatalogModel[];
  sandboxes: string[];
  vercelImage?: string;
  credentials: CredentialInfo[];
  available: boolean;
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
  reviewSavedModels,
}: {
  value: GenerationSettings;
  onChange: (value: GenerationSettings, modelField?: "authorModel" | "verifierModel") => void;
  options: GenerationOptions | null;
  disabled: boolean;
  reviewSavedModels?: (useRecommended: boolean) => void;
}) {
  // Each managed option is gated by its own flag. Until options load nothing managed is
  // offered, so a bring-your-own-key deployment never shows managed access.
  const managed = options?.managed ?? { models: false, sandbox: false };
  const problem = options ? generationSelectionProblem(value, options) : undefined;
  const details = useRef<HTMLDetailsElement>(null);
  // Reveal invalid settings, but leave closing the panel to the user.
  useEffect(() => {
    if (problem !== undefined && details.current) details.current.open = true;
  }, [problem]);
  const fields = <AdvancedFields {...{ value, onChange, options, managed }} />;
  return (
    <fieldset disabled={disabled} className="min-w-0 border-0 p-0">
      {reviewSavedModels && (
        <div className="mb-5 space-y-3 rounded-lg border border-border p-4">
          <p role="status" className="text-sm text-muted-foreground">
            GPT-6.1 Sol may have been saved as an earlier default. Keep your saved models or update
            GPT-6.1 Sol to the current recommendation.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" onClick={() => reviewSavedModels(true)}>
              Use Recommended Models
            </Button>
            <Button type="button" variant="secondary" onClick={() => reviewSavedModels(false)}>
              Keep Saved Models
            </Button>
          </div>
        </div>
      )}
      <details ref={details} className="group">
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
