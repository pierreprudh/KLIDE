import type { PeerAgent } from "./coordinationPeers";
import { isDelegateProvider, providerName } from "../../agent/providers";
import { AgentMark } from "../fileMarks";
import { KIT_NAME } from "../../agent/kit";
import { KlideMark, ProviderLogo } from "./icons";

/** A participant identifies the coding agent, independent of its model. */
export function codingAgentMark(provider?: PeerAgent | null, size = 16) {
  if (!provider) return { node: <AgentMark size={size} />, label: "Agent" };
  return provider !== "kit" && isDelegateProvider(provider)
    ? { node: <ProviderLogo id={provider} size={size} />, label: providerName(provider) }
    : { node: <KlideMark size={size} />, label: KIT_NAME };
}
