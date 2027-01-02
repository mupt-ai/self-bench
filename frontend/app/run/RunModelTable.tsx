import { X } from "lucide-react";
import { useState } from "react";
import type { CredentialInfo } from "../../../src/db/credentials";
import type { RunBatchSelection } from "../../../src/evaluation/batches/create";
import type { CatalogModel } from "../../../src/gateway/catalog";
import { evaluationRequestId } from "../../shared/api/evaluation";
import { Notice } from "../../shared/ui/ui";
import type { SavedHarness } from "../harnesses/harness-api";
import { hasDuplicateModelSelections } from "./model-selection";
import { RunModelRow } from "./RunModelRow";

export function RunModelTable<D extends Pick<RunBatchSelection, "models">>({
  models,
  credentials,
  draft,
  saved,
  onChange,
}: {
  models: CatalogModel[];
  credentials: CredentialInfo[];
  draft: D;
  /** The workspace's saved harnesses, which each row's Harness also offers. */
  saved?: SavedHarness[];
  onChange(value: NoInfer<D>): void;
}) {
  const [rowKeys] = useState(() => new WeakMap<RunBatchSelection["models"][number], string>());
  return (
    <div className="divide-y divide-border">
      {hasDuplicateModelSelections(models, draft.models, credentials) && (
        <Notice>
          Duplicate configurations cannot run. Choose a different model, thinking level, or harness.
        </Notice>
      )}
      {draft.models.map((selected, index) => {
        const rowKey = rowKeys.get(selected) ?? evaluationRequestId();
        rowKeys.set(selected, rowKey);
        const model: CatalogModel = models.find((entry) => entry.id === selected.catalogId) ?? {
          id: selected.catalogId,
          label: "Model",
          provider: "custom",
          model: "",
          harnesses: [],
          source: "",
        };
        return (
          <section key={rowKey} className="relative min-w-0">
            <RunModelRow
              model={model}
              models={models}
              credentials={credentials}
              selection={draft.models[index]}
              saved={saved}
              onChange={(selection) => {
                rowKeys.set(selection, rowKey);
                onChange({
                  ...draft,
                  models: draft.models.map((entry, position) =>
                    position === index ? selection : entry,
                  ),
                });
              }}
            />
            <button
              type="button"
              className="absolute right-0 top-10 flex h-9 w-10 items-center justify-center rounded-md border-0 bg-transparent p-0 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring xl:top-3"
              aria-label={`Remove ${model.label}`}
              onClick={() => {
                onChange({
                  ...draft,
                  models:
                    draft.models.length === 1
                      ? [{ catalogId: "", credentialId: "", harnesses: [] }]
                      : draft.models.filter((_entry, position) => position !== index),
                });
              }}
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </section>
        );
      })}
    </div>
  );
}
