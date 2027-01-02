import { Plus } from "lucide-react";
import type { ReactNode } from "react";
import type { CredentialInfo } from "../../../src/db/credentials";
import type { RunBatchSelection } from "../../../src/evaluation/batches/create";
import type { CatalogModel } from "../../../src/gateway/catalog";
import { InfoTooltip } from "../../shared/ui/tooltip";
import { Button } from "../../shared/ui/ui";
import type { SavedHarness } from "../harnesses/harness-api";
import { customModel, savedCustomModels } from "./model-selection";
import { RunModelTable } from "./RunModelTable";

export function RunGrid({ children }: { children: ReactNode }) {
  return (
    <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_18rem]">{children}</div>
  );
}
export function ModelsPanel({
  children,
  disabled,
  action,
  count,
}: {
  children: ReactNode;
  disabled: boolean;
  action?: ReactNode;
  count?: number;
}) {
  return (
    <fieldset className="panel min-w-0 p-0" disabled={disabled}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div>
          <h2 className="text-sm font-medium">Models and Harnesses</h2>
          {count !== undefined && (
            <p className="mt-1 text-xs text-muted-foreground">{count} of 12 configurations</p>
          )}
        </div>
        {action}
      </div>
      {children}
    </fieldset>
  );
}

/** A Run page's models and harnesses, up to 12 configurations. */
export function RunModelsPanel<D extends RunBatchSelection>({
  models,
  credentials,
  draft,
  saved,
  disabled,
  onChange,
}: {
  models: CatalogModel[];
  credentials: CredentialInfo[];
  draft: D;
  /** The workspace's saved harnesses, which each row's Harness also offers. */
  saved?: SavedHarness[];
  disabled: boolean;
  onChange(value: NoInfer<D>): void;
}) {
  return (
    <ModelsPanel
      disabled={disabled}
      count={draft.models.length}
      action={
        <InfoTooltip label="Add Model">
          <Button
            type="button"
            size="icon"
            aria-label="Add Model"
            disabled={draft.models.length >= 12 || draft.models.some((model) => !model.catalogId)}
            onClick={() =>
              onChange({
                ...draft,
                models: [...draft.models, { catalogId: "", credentialId: "", harnesses: [] }],
              })
            }
          >
            <Plus className="size-4" aria-hidden="true" />
          </Button>
        </InfoTooltip>
      }
    >
      <RunModelTable
        models={[...savedCustomModels(credentials), ...models, customModel]}
        credentials={credentials}
        draft={draft}
        saved={saved}
        onChange={onChange}
      />
    </ModelsPanel>
  );
}
