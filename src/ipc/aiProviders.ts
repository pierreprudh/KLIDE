import { invoke } from "@tauri-apps/api/core";
import type { ProviderRow } from "../agent/providerCatalog";
import type { Eyes } from "../components/ai/sight";

/** The Rust registry, one published row per Provider — the same rows the
 *  generated mirror (`src/agent/providerCatalog.generated.ts`) holds for
 *  first paint. Read live to verify the mirror, not to drive the picker. */
export function listProviders(): Promise<ProviderRow[]> {
  return invoke<ProviderRow[]>("ai_list_providers");
}

export type ProviderKeyStatus = {
  hasKey: boolean;
  /** `command`: no key saved, a token is minted per request
   *  (`ProviderRow.keyCommand`, Vertex's gcloud). `cli`: the key the
   *  provider's own CLI holds (OpenCode's, for OpenCode Go). */
  source: "keychain" | "env" | "reference" | "command" | "cli" | "none";
};

/** One account-scoped part of a hosted endpoint — an Azure resource, an AWS
 *  region, a Cloudflare account. A name, not a secret. */
export type EndpointVarStatus = {
  name: string;
  value: string | null;
  source: "settings" | "env" | "none";
};

export type ProviderModelMetadata = {
  id: string;
  contextLength?: number | null;
  supportsTools?: boolean | null;
  inputPerMillion?: number | null;
  outputPerMillion?: number | null;
  /** What the endpoint says the model is for — `chat`, `embedding`, `ocr`.
   *  or `decision`. Absent when it didn't say (most endpoints); such a model is offered. */
  task?: string | null;
};

/** False only when the endpoint listed the model as for something other than
 *  chat — an embedding, OCR or decision model served beside the chat ones. */
export function modelChats(meta: ProviderModelMetadata | undefined): boolean {
  return meta?.task !== "embedding" && meta?.task !== "ocr" && meta?.task !== "decision";
}

/** What a run on this pair costs the user — the Provider's call, never the
 *  model name's (`model_capabilities::PriceClass`). */
export type ModelPriceClass =
  | { kind: "subscription" }
  | { kind: "local" }
  | { kind: "priced"; inputPerMillion: number; outputPerMillion: number }
  | { kind: "unknown" };

export type ModelMaker =
  | "anthropic"
  | "open-ai"
  | "google"
  | "meta"
  | "mistral"
  | "deep-seek"
  | "qwen"
  | "xai"
  | "liquid-ai"
  | "microsoft"
  | "mini-max"
  | "moonshot"
  | "zai"
  | "sakana";

/** The one answer to "what can this model do" (`model_capabilities.rs`).
 *  `contextWindow` is `null` when nobody published one — the gauge reads
 *  "—" rather than a made-up number. `reasoningLevels` empty means no dial. */
export type ModelCapabilities = {
  contextWindow: number | null;
  maxOutputTokens?: number | null;
  supportsTools: boolean;
  supportsVision: boolean;
  reasoningLevels: string[];
  defaultReasoningLevel?: string;
  priceClass: ModelPriceClass;
  maker: ModelMaker | null;
};

export type StartLocalProviderInput = {
  provider: string;
  model: string;
  concurrency?: number;
};

/** Typed frontend Adapter for the `ai_*` Provider command family.
 * Components ask Provider-shaped questions and no longer repeat Rust command
 * names, argument keys, or wire response types throughout the UI. */
export function listProviderModels(provider: string): Promise<string[]> {
  return invoke<string[]>("ai_provider_models", { provider });
}

/** `workspace` resolves a `${VAR}` reference from that folder's `.env` first —
 *  pass the open folder when the caller has it, so the answer doesn't depend
 *  on whether the window has announced it to Rust yet. */
export function readProviderKeyStatus(provider: string, workspace?: string | null): Promise<ProviderKeyStatus> {
  return invoke<ProviderKeyStatus>("ai_provider_key_status", { provider, workspace: workspace ?? null });
}

export function readProviderEndpoint(provider: string, workspace?: string | null): Promise<EndpointVarStatus[]> {
  return invoke<EndpointVarStatus[]>("ai_provider_endpoint_status", { provider, workspace: workspace ?? null });
}

/** Save one endpoint variable; `null` clears it back to the env / `.env`. */
export function setProviderEndpointValue(name: string, value: string | null): Promise<void> {
  return invoke("ai_set_provider_endpoint_value", { name, value });
}

/** One of a provider's saved keys (`provider_keys.rs`). A pasted key's value
 *  never crosses the wire — only its label; a reference shows its `${VAR}`. */
export type SavedKey = { id: string; label: string; reference?: string };
/** Every saved key and the main one — the only key that gets used. */
export type ProviderKeys = { keys: SavedKey[]; main: string | null };

export function listProviderKeys(provider: string): Promise<ProviderKeys> {
  return invoke<ProviderKeys>("provider_keys_list", { provider });
}

export function addProviderKey(
  provider: string,
  input: { label?: string; key?: string; reference?: string; makeMain: boolean; replaces?: string },
): Promise<ProviderKeys> {
  return invoke<ProviderKeys>("provider_keys_add", {
    provider,
    label: input.label ?? null,
    key: input.key ?? null,
    reference: input.reference ?? null,
    makeMain: input.makeMain,
    replaces: input.replaces ?? null,
  });
}

export function setMainProviderKey(provider: string, id: string): Promise<ProviderKeys> {
  return invoke<ProviderKeys>("provider_keys_set_main", { provider, id });
}

export function removeProviderKey(provider: string, id: string): Promise<ProviderKeys> {
  return invoke<ProviderKeys>("provider_keys_remove", { provider, id });
}

export function listProviderModelMetadata(
  provider: string,
): Promise<ProviderModelMetadata[]> {
  return invoke<ProviderModelMetadata[]>("ai_provider_model_meta", { provider });
}

/** Every fact about a pair in one round-trip, memoised in Rust. Pass
 *  `allowActivationProbe: false` to stay passive: Ollama's reasoning check can
 *  issue a tiny chat that loads a cold model, and a resumed transcript must
 *  not do that until its first send. */
export function readModelCapabilities(
  provider: string,
  model: string,
  allowActivationProbe = true,
): Promise<ModelCapabilities> {
  return invoke<ModelCapabilities>("ai_model_capabilities", {
    provider,
    model,
    allowActivationProbe,
  });
}

/** The pair's list price per million tokens, or `null` unless the Provider
 *  bills per token and the model is in the table. */
export function readModelPricing(
  provider: string,
  model: string,
): Promise<{ inputPerMillion: number; outputPerMillion: number } | null> {
  return invoke<{ inputPerMillion: number; outputPerMillion: number } | null>("ai_model_pricing", {
    provider,
    model,
  });
}

export function modelSupportsTools(provider: string, model: string): Promise<boolean> {
  return invoke<boolean>("ai_model_supports_tools", { provider, model });
}

export function modelSupportsReflection(provider: string, model: string): Promise<boolean> {
  return invoke<boolean>("ai_model_supports_reflection", { provider, model });
}

/** The reasoning efforts this pair actually accepts, weakest first. Empty
 *  means no dial — Rust reads the Codex CLI's model manifest for a Codex run,
 *  so the picker offers that model's set rather than a guess. */
export function modelReflectionLevels(provider: string, model: string): Promise<string[]> {
  return invoke<string[]>("ai_model_reflection_levels", { provider, model });
}

export function modelSupportsVision(provider: string, model: string): Promise<boolean> {
  return invoke<boolean>("ai_model_supports_vision", { provider, model });
}

/** Who would describe a photo for this pair, if it cannot see one: the
 *  Settings pair when usable, else an installed local vision model, else a
 *  hosted default behind a key. `null` means a photo should still be refused.
 *  Rust owns the order (`agent::sight`); this only asks. */
export function resolveEyes(
  provider: string,
  model: string,
  setting: { provider: string; model: string } | undefined,
  workspaceRoot: string | null,
): Promise<Eyes | null> {
  return invoke<Eyes | null>("ai_sight_eyes", {
    provider,
    model,
    eyesProvider: setting?.provider,
    eyesModel: setting?.model,
    workspaceRoot,
  });
}

/** The model's trained window, or `null` when nobody published one. */
export function readProviderContextWindow(
  provider: string,
  model: string,
): Promise<number | null> {
  return invoke<number | null>("ai_context_window", { provider, model });
}

export function readLocalProviderStatus(provider: string): Promise<boolean> {
  return invoke<boolean>("ai_local_server_status", { provider });
}

export function readLocalProviderDetails(provider: string): Promise<{ ready: boolean; owned: boolean }> {
  return invoke("ai_local_server_details", { provider });
}

export type LocalSetupProgress = {
  phase: "idle" | "checking" | "engine" | "model" | "loading" | "failed";
  downloadedBytes: number; totalBytes: number | null; error: string | null;
};
export function readLocalSetupProgress(provider: string): Promise<LocalSetupProgress> {
  return invoke("ai_local_setup_progress", { provider });
}

export async function startLocalProvider({
  provider,
  model,
  concurrency,
}: StartLocalProviderInput): Promise<boolean> {
  const started = await invoke<boolean>("ai_local_server_start", { provider, model, concurrency });
  if (started && provider === "ollama") {
    window.dispatchEvent(new CustomEvent(LOCAL_MODEL_CHANGED_EVENT, { detail: { provider } }));
  }
  return started;
}

export async function stopLocalProvider(provider: string): Promise<void> {
  await invoke("ai_local_server_stop", { provider });
}

export const LOCAL_MODEL_CHANGED_EVENT = "klide:local-model-changed";
export type LlamaSetupInfo = {
  machine: { chip: string; memoryGb: number | null; cpuCores: number; acceleration: string };
  models: { id: string; label: string; maker: string; description: string; url: string; quantization: string; downloadGb: number; memoryGb: number; registrySource?: string; publisher?: string; providerRelease?: boolean }[];
  recommendedModel: string | null;
  selectedModel: string | null;
  memoryBudgetGb: number | null;
  runtimeInstalled: boolean;
};
export function readLlamaSetupInfo(): Promise<LlamaSetupInfo> {
  return invoke<LlamaSetupInfo & { registryModels?: LlamaSetupInfo["models"] }>("ai_llamacpp_setup_info")
    .then(({ registryModels = [], ...info }) => ({ ...info, models: [...info.models, ...registryModels] }));
}
export type RegistryDiscovery = { models: LlamaSetupInfo["models"]; checked: number; unavailable: number };
export function discoverRegistryModels(): Promise<RegistryDiscovery> {
  return invoke<RegistryDiscovery>("ai_llamacpp_discover_models");
}
export function installLlamaRuntime(): Promise<void> {
  return invoke("ai_llamacpp_install");
}
export async function selectLlamaModel(model: string): Promise<void> {
  await invoke("ai_llamacpp_select_model", { model });
  localStorage.setItem("klide.model.llamacpp", model);
  window.dispatchEvent(new CustomEvent(LOCAL_MODEL_CHANGED_EVENT, { detail: { provider: "llamacpp", model } }));
}

export type SubscriptionStatus = {
  provider: string;
  installed: boolean;
  connected: boolean;
  detail: string;
  commandPath?: string | null;
  loginOptions: string[];
  /** Rust has the CLI's official installer (`Delegate::install_command`). */
  installable?: boolean;
};

export function readSubscriptionStatus(provider: string): Promise<SubscriptionStatus> {
  return invoke<SubscriptionStatus>("ai_subscription_status", { provider });
}

export type LocalModelOptions = { running: boolean; models: string[] };
export function localModelOptions(provider: string): Promise<LocalModelOptions> {
  return invoke("ai_local_model_options", { provider });
}
export function testLocalModel(provider: string, model: string): Promise<void> {
  return invoke("ai_test_local_model", { provider, model });
}
