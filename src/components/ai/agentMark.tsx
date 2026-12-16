import type { ProviderId } from "../../agent/types";
import { isDelegateProvider, providerName } from "../../agent/providers";
import { AgentMark } from "../fileMarks";
import { KlideMark, ProviderLogo } from "./icons";

/** A participant identifies the coding agent, independent of its model. */
export function codingAgentMark(provider?: ProviderId | null, size = 16) {
  if (!provider) return { node: <AgentMark size={size} />, label: "Klide agent" };
  return isDelegateProvider(provider)
    ? { node: <ProviderLogo id={provider} size={size} />, label: providerName(provider) }
    : { node: <KlideMark size={size} />, label: "Kit" };
}
