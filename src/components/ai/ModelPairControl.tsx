import { useEffect, useState } from "react";
import { DEFAULT_MODELS, PROVIDER_GROUPS } from "../../agent/providers";
import type { ProviderId } from "../../agent/types";
import { listProviderModels } from "../../ipc/aiProviders";
import { ModelPicker } from "./ModelPicker";
import { ProviderLogo } from "./icons";

// One provider + model pairing, as Settings rows pick them: a provider select
// over the picker's groups and the same ModelPicker the AI panel uses. With
// `automatic`, an empty provider is a real choice — "let Klide decide" — and
// the model picker steps aside.
export function ModelPairControl({
  label,
  provider,
  model,
  groups: groupLabels,
  automatic,
  align = "end",
  defaultModelForProvider = (p: string) => DEFAULT_MODELS[p as ProviderId] ?? "",
  onChange,
}: {
  label: string;
  provider: string;
  model: string;
  groups: string[];
  /** The caption of the empty choice, when there is one. */
  automatic?: string;
  /** Which edge the pair hugs: Settings rows push it right. */
  align?: "start" | "end";
  defaultModelForProvider?: (provider: string) => string;
  onChange: (provider: string, model: string) => void;
}) {
  const groups = PROVIDER_GROUPS.filter((g) => groupLabels.includes(g.label));
  // Real model list for the chosen provider (installed Ollama/MLX models, or a
  // hosted catalog), fetched the same way the AI panel does. Refetched whenever
  // the advisor provider changes so the model dropdown always reflects it.
  const [models, setModels] = useState<string[]>([]);
  useEffect(() => {
    let alive = true;
    if (!provider) {
      setModels([]);
      return;
    }
    listProviderModels(provider)
      .then((list) => alive && setModels(list))
      .catch(() => alive && setModels([]));
    return () => {
      alive = false;
    };
  }, [provider]);
  return (
    <div className="klide-settings-model-pair" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", justifyContent: align === "end" ? "flex-end" : "flex-start" }}>
      <select
        aria-label={`${label} provider`}
        className="klide-field klide-settings-provider-select"
        value={provider}
        onChange={(e) => {
          const p = e.target.value;
          onChange(p, p ? defaultModelForProvider(p) : "");
        }}
      >
        {automatic && <option value="">{automatic}</option>}
        {groups.map((g) => (
          <optgroup key={g.label} label={g.label}>
            {g.items
              .filter((it) => it.available)
              .map((it) => (
                <option key={it.id} value={it.id}>
                  {it.name}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
      {provider && (
        <div className="klide-settings-model-choice">
          <span aria-hidden="true"><ProviderLogo id={provider as ProviderId} size={16} /></span>
          <ModelPicker
            provider={provider as ProviderId}
            model={model}
            availableModels={models}
            direction="down"
            fluid
            onChange={(m) => onChange(provider, m)}
          />
        </div>
      )}
    </div>
  );
}
