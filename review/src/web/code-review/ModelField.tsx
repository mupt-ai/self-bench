import { useId } from "react";
import type { CredentialInfo } from "../../../../src/db/credentials";
import type { CatalogModel } from "../../../../src/gateway/catalog";
import { ModelPicker } from "../primitives/ModelPicker";
import { fieldStyles, Select } from "../primitives/ui";
import { credentialRunsAll } from "../run/model-selection";

import type { ReviewModel } from "./review-models";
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
  const serves = (model: CatalogModel, key: CredentialInfo) =>
    credentialRunsAll(model, key, ["pi"]);
  const key = keys.find((k) => k.id === value.credentialId);
  const available = key ? models.filter((model) => serves(model, key)) : [];
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label htmlFor={`${id}-key`} className={fieldStyles}>
        {name} API Key
        <Select
          id={`${id}-key`}
          aria-label={`${name} API Key`}
          required
          value={value.credentialId}
          onChange={(e) => onChange({ credentialId: e.target.value, model: "" })}
        >
          <option value="">Select API Key</option>
          {keys
            .filter((k) => k.id === value.credentialId || models.some((model) => serves(model, k)))
            .map((k) => (
              <option key={k.id} value={k.id}>
                {k.name} · {k.kind}
              </option>
            ))}
        </Select>
      </label>
      <div className={fieldStyles}>
        <label htmlFor={id}>{name} Model</label>
        <ModelPicker
          id={id}
          label={`${name} Model`}
          disabled={!key || !available.length}
          models={available}
          value={value.model}
          onSelect={(model) => onChange({ ...value, model: model.id })}
        />
      </div>
    </div>
  );
}
