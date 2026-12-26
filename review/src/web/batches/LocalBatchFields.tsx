import type { GenerationSettings } from "../../../../src/contracts/generation";
import type { localModels } from "../../../../src/contracts/local-generation";
import { recommendedGenerationModel } from "../../../../src/generation/settings/defaults";
import type { GenerationOptions } from "../generation/GenerationFields";
import { SandboxFields } from "../generation/GenerationSandboxFields";
import { cn } from "../primitives/cn";
import { InfoTooltip } from "../primitives/tooltip";
import { fieldStyles, Select } from "../primitives/ui";

type Model = (typeof localModels)[number];

// Only families supported by the native CLI; never select an API route from the catalog.
export function preferredLocalModel(): Model {
  const aliases = new Map<string, Model>([
    ["claude-fable-5-2", "fable"],
    ["claude-opus-5-6", "opus"],
  ]);
  return aliases.get(recommendedGenerationModel((id) => aliases.has(id)) ?? "") ?? "fable";
}

export function localBatchSettings(settings: GenerationSettings, model: Model): GenerationSettings {
  return {
    ...settings,
    modelAccess: "local",
    modelCredentialId: undefined,
    authorModel: model,
    verifierModel: model,
    reasoning: "high",
  };
}

/** Never persist the local plan or overwrite the user's separate workspace model choice. */
export function withBatchSandbox(settings: GenerationSettings, sandbox: GenerationSettings) {
  return {
    ...settings,
    sandbox: sandbox.sandbox,
    sandboxCredentialId: sandbox.sandboxCredentialId,
    sandboxImage: sandbox.sandboxImage,
    harborEnvironment: sandbox.harborEnvironment,
    harborCredentialId: sandbox.harborCredentialId,
  };
}

export function BatchExecution({
  local,
  disabled,
  onChange,
}: {
  local: boolean;
  disabled: boolean;
  onChange(local: boolean): void;
}) {
  return (
    <label htmlFor="batch-execution" className={cn(fieldStyles, "mb-6")}>
      <span className="flex items-center gap-1.5">
        Execution
        <InfoTooltip label="Run on your Mac uses your own Claude Code sign-in. You approve each model attempt in Terminal. Compile and Harbor checks still use the sandbox below. Available for pull request batches only." />
      </span>
      <Select
        id="batch-execution"
        aria-label="Execution"
        value={local ? "local" : "standard"}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value === "local")}
      >
        <option value="standard">Workspace Models</option>
        <option value="local">Run on My Mac</option>
      </Select>
    </label>
  );
}

export function LocalBatchFields({
  disabled,
  options,
  model,
  onModel,
  value,
  onChange,
}: {
  disabled: boolean;
  options: GenerationOptions;
  model: Model;
  onModel(model: Model): void;
  value: GenerationSettings;
  onChange(value: GenerationSettings): void;
}) {
  return (
    <fieldset
      disabled={disabled}
      className="grid min-w-0 gap-6 border-0 p-0"
      aria-label="Claude Code"
    >
      <label htmlFor="batch-claude-model" className={fieldStyles}>
        <span className="flex items-center gap-1.5">
          Claude Code Model{" "}
          <InfoTooltip label="Pick a model your Claude plan offers. Paid usage credits may apply. SelfBench does not switch to another provider or API key if access is unavailable." />
        </span>
        <Select
          id="batch-claude-model"
          aria-label="Claude Code Model"
          value={model}
          onChange={(event) => onModel(event.target.value as Model)}
        >
          <option value="fable">Claude Fable</option>
          <option value="opus">Claude Opus</option>
        </Select>
      </label>
      <SandboxFields
        {...{ value, onChange, options }}
        managed={options.managed ?? { models: false, sandbox: false }}
      />
    </fieldset>
  );
}
