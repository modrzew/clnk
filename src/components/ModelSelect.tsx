import type { ModelInfo, ModelRef } from "../../shared/protocol";
import { cx } from "../lib/cx";
import { groupByProvider, modelKey } from "../lib/models";
import styles from "./ModelSelect.module.css";

interface ModelSelectProps {
  models: ModelInfo[];
  value: ModelRef | undefined;
  onChange: (model: ModelRef) => void;
  /** Compact sits quietly beside the message box. Field is a full-width form field. */
  variant?: "compact" | "field";
}

export function ModelSelect({
  models,
  value,
  onChange,
  variant = "compact",
}: ModelSelectProps) {
  const selected = value ? modelKey(value) : "";
  const known = models.some((model) => modelKey(model) === selected);
  return (
    <select
      className={cx(styles.select, variant === "field" && styles.field)}
      aria-label="Model"
      title={value ? modelKey(value) : undefined}
      value={selected}
      onChange={(event) => {
        const model = models.find((m) => modelKey(m) === event.target.value);
        if (model) onChange({ provider: model.provider, id: model.id });
      }}
    >
      {value && !known && (
        <option value={selected}>{value.id} (unavailable)</option>
      )}
      {groupByProvider(models).map(([provider, list]) => (
        <optgroup key={provider} label={provider}>
          {list.map((model) => (
            <option key={modelKey(model)} value={modelKey(model)}>
              {model.name || model.id}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** The model in the picker's place, for when there's nothing to pick from. */
export function ModelLabel({ model }: { model: ModelRef }) {
  return <span className={styles.select}>{model.id}</span>;
}
