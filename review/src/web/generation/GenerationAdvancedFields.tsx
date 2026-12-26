import type { GenerationSettings } from "../../../../src/contracts/generation";
import type { CredentialInfo } from "../../../../src/db/credentials";
import { generationCredentialRuns, managedRuns } from "../../../../src/generation/settings/models";
import { ModelPicker } from "../primitives/ModelPicker";
import { InfoTooltip } from "../primitives/tooltip";
import { fieldStyles, Select } from "../primitives/ui";
import type { GenerationOptions } from "./GenerationFields";
import { SandboxFields } from "./GenerationSandboxFields";
import { chosenModels, generationHints, modelCredentialMatches } from "./generation-defaults";

const pairRow = "grid min-w-0 gap-6 sm:grid-cols-2";

/** The advanced panel: every model, sandbox, and credential selection for a generation run. */
export function AdvancedFields({
  value,
  onChange,
  options,
  managed,
}: {
  value: GenerationSettings;
  onChange: (value: GenerationSettings) => void;
  options: GenerationOptions | null;
  /** Managed models and managed sandboxes are gated by independent platform keys. */
  managed: { models: boolean; sandbox: boolean };
}) {
  const hints = generationHints(managed, options?.sandboxes.includes("docker") ?? false);
  const models = options?.models ?? [];
  const chosen = chosenModels(value, models);
  // Managed access runs on OpenRouter, so it offers only the models OpenRouter serves. Stored
  // credentials offer the models one of them can run: a Dari connection's, among them.
  const credentials = options?.credentials ?? [];
  const offered =
    value.modelAccess === "managed"
      ? models.filter(managedRuns)
      : models.filter((model) =>
          credentials.some((credential) => generationCredentialRuns(model, credential)),
        );
  const compatible = (credential: CredentialInfo) => modelCredentialMatches(credential, chosen);
  return (
    <div className="grid min-w-0 gap-6">
      {!options?.available && (
        <p role="alert" className="text-sm text-destructive">
          Generation credentials are not available. Configure credential storage before generating
          tasks.
        </p>
      )}
      <div className={pairRow}>
        {(["authorModel", "verifierModel"] as const).map((field) => {
          const label = field === "authorModel" ? "Author Model" : "Verifier Model";
          return (
            <div key={field} className={`${fieldStyles} content-start`}>
              <label htmlFor={`generation-${field}`}>{label}</label>
              <ModelPicker
                id={`generation-${field}`}
                label={label}
                models={offered}
                value={value[field]}
                onSelect={(model) => onChange({ ...value, [field]: model.id })}
              />
            </div>
          );
        })}
      </div>
      <div className={pairRow}>
        <label htmlFor="generation-reasoning" className={`${fieldStyles} content-start`}>
          Reasoning
          <Select
            id="generation-reasoning"
            aria-label="Reasoning"
            value={value.reasoning}
            onChange={(event) =>
              onChange({
                ...value,
                reasoning: event.target.value as GenerationSettings["reasoning"],
              })
            }
          >
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
          </Select>
        </label>
      </div>
      <div className={pairRow}>
        <label htmlFor="generation-model-access" className={`${fieldStyles} content-start`}>
          <span className="flex items-center gap-1.5">
            Model Access
            <InfoTooltip label={hints.modelAccess} />
          </span>
          <Select
            id="generation-model-access"
            aria-label="Model Access"
            value={value.modelAccess}
            onChange={(event) =>
              onChange({
                ...value,
                modelAccess: event.target.value as GenerationSettings["modelAccess"],
                modelCredentialId: undefined,
              })
            }
          >
            {managed.models && <option value="managed">Managed</option>}
            <option value="credential">My Credentials</option>
          </Select>
        </label>
        {value.modelAccess === "credential" && (
          <label htmlFor="generation-model-key" className={`${fieldStyles} content-start`}>
            Model Credential
            <Select
              id="generation-model-key"
              aria-label="Model Credential"
              value={value.modelCredentialId ?? ""}
              onChange={(event) =>
                onChange({ ...value, modelCredentialId: event.target.value || undefined })
              }
            >
              <option value="">Choose a Credential</option>
              {value.modelCredentialId &&
                !options?.credentials.some(
                  (item) => item.id === value.modelCredentialId && compatible(item),
                ) && <option value={value.modelCredentialId}>Unavailable Credential</option>}
              {options?.credentials.filter(compatible).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </Select>
          </label>
        )}
      </div>
      <SandboxFields {...{ value, onChange, options, managed }} />
    </div>
  );
}
