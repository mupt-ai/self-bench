import { Plus } from "lucide-react";
import { useId } from "react";
import { verificationPlanModel } from "../../../src/code-review/validation/contracts";
import type { CredentialInfo } from "../../../src/db/credentials";
import type { CatalogModel } from "../../../src/gateway/catalog";
import { ModelPicker } from "../../shared/ui/ModelPicker";
import { Button, fieldStyles, Select } from "../../shared/ui/ui";
import { credentialRunsAll } from "../run/model-selection";
import type { ReviewModel } from "./review-models";

export function serves(model: CatalogModel, key: CredentialInfo) {
  return key.subscription
    ? !!verificationPlanModel(model.id, key)
    : credentialRunsAll(model, key, ["pi"]);
}

export function ModelField({
  name,
  keys,
  models,
  value,
  onChange,
}: {
  name: string;
  keys: CredentialInfo[];
  models: CatalogModel[];
  value: ReviewModel;
  onChange: (v: ReviewModel) => void;
}) {
  const id = useId();
  const label = keys.some((k) => k.subscription) ? "Credential" : "API Key";
  const available = models.filter((model) => keys.some((key) => serves(model, key)));
  const selected = available.find((model) => model.id === value.model);
  const compatible = selected ? keys.filter((key) => serves(selected, key)) : [];
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className={fieldStyles}>
        <label htmlFor={id}>{name} Model</label>
        <ModelPicker
          id={id}
          label={`${name} Model`}
          disabled={!available.length}
          models={available}
          value={value.model}
          onSelect={(model) => {
            const choices = keys.filter((key) => serves(model, key));
            const key =
              choices.find((k) => k.id === value.credentialId) ??
              (choices.length === 1 ? choices[0] : undefined);
            onChange({ credentialId: key?.id ?? "", model: model.id });
          }}
        />
      </div>
      <label htmlFor={`${id}-key`} className={fieldStyles}>
        {name} {label}
        <Select
          id={`${id}-key`}
          aria-label={`${name} ${label}`}
          required
          disabled={!selected || compatible.length === 1}
          value={value.credentialId}
          onChange={(e) => onChange({ ...value, credentialId: e.target.value })}
        >
          <option value="">Select {label}</option>
          {compatible.map((k) => (
            <option key={k.id} value={k.id}>
              {k.name} · {k.subscription ? "Codex Subscription" : k.kind}
            </option>
          ))}
        </Select>
      </label>
    </div>
  );
}

export function AddReviewKey({ onAdd }: { onAdd: () => void }) {
  return (
    <Button type="button" size="small" onClick={onAdd}>
      <Plus className="mr-1 size-4" aria-hidden="true" />
      Add API Key
    </Button>
  );
}
