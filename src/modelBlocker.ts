import { isDelegateId } from "./delegates";
import type { ProviderId } from "./agent/types";

/** Why the chosen provider cannot answer a first message, in plain words, or
 *  null. Only for facts already confirmed: a probe still running, or one that
 *  failed, says nothing. */
export function modelBlocker({ provider, name, model, ollamaChecked, missingClis, keyless }: {
  provider: ProviderId;
  name: string;
  model: string;
  /** Ollama has answered (or refused) the question "which models?". */
  ollamaChecked: boolean;
  missingClis: ReadonlySet<string>;
  keyless: ReadonlySet<string>;
}): string | null {
  if (provider === "ollama") return ollamaChecked && !model ? `${name} has no model ready.` : null;
  if (isDelegateId(provider)) return missingClis.has(provider) ? `${name} is not installed.` : null;
  return keyless.has(provider) ? `${name} needs an API key.` : null;
}
