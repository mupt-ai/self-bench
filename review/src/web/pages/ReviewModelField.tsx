import type { CredentialInfo } from "../../../../src/db/credentials";
import type { CatalogModel } from "../../../../src/gateway/catalog";
import { ModelPicker } from "../primitives/ModelPicker";
import { fieldStyles, Input, Select } from "../primitives/ui";
import { credentialRunsAll } from "../run/model-selection";

type Selection = { credentialId: string; model: string };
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
  value: Selection;
  onChange: (v: Selection) => void;
}) {
  const key = keys.find((k) => k.id === value.credentialId);
  const pick = (model: string) => onChange({ ...value, model });
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label htmlFor={`${name}-key`} className={fieldStyles}>
        {name} API Key
        <Select
          id={`${name}-key`}
          required
          value={value.credentialId}
          onChange={(e) => onChange({ credentialId: e.target.value, model: "" })}
        >
          <option value="">Select API Key</option>
          {keys.map((k) => (
            <option key={k.id} value={k.id}>
              {k.name} · {k.kind}
            </option>
          ))}
        </Select>
      </label>
      <div className={fieldStyles}>
        <label htmlFor={name}>{name} Model</label>
        {key?.kind === "custom" ? (
          <Input
            id={name}
            required
            placeholder="Model ID"
            value={value.model}
            onChange={(e) => pick(e.target.value)}
          />
        ) : (
          <ModelPicker
            id={name}
            label={`${name} Model`}
            disabled={!key}
            models={
              key
                ? models.filter((m) => m.id !== "custom" && credentialRunsAll(m, key, ["pi"]))
                : []
            }
            value={value.model}
            onSelect={(m) => pick(m.id)}
          />
        )}
      </div>
    </div>
  );
}
