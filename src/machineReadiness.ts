// "Can this provider run on that Machine?" — one rule for the Focus picker
// and Move. Rust owns it (`machines::remote_need`, which a remote start is
// admitted by); `machineReadiness.cases.json` is read by a Rust test and by
// `machineReadiness.test.ts`, so the two can't drift. This file adds the half
// only the frontend has: the machine's last checked status.
import { providerLabel } from "./agent/providerCatalog";
import { HARNESS_SOURCE_PREFIX, HERMES_SOURCE_PREFIX, routedSelection } from "./agent/harnessSource";
import { customProviderSync, isCustomProvider } from "./customProviders";
import { REMOTE_AGENTS, isRemoteApiProvider, type MachineStatus } from "./ipc/machines";

/** What a run needs from the machine (Rust `machines::RemoteNeed`). */
export type RemoteNeed =
  /** A CLI agent on its own login: installed and signed in there. */
  | { kind: "agentLogin"; agent: string }
  /** A CLI agent routed to an API or a self-hosted endpoint: installed there and that source's key — no login. */
  | { kind: "routedAgent"; agent: string; api: string }
  /** Kit on a hosted API or a self-hosted endpoint: its key or address there. */
  | { kind: "kit"; api: string }
  | { kind: "unsupported" };

/** A model source by the name the person knows it under. */
export function sourceLabel(id: string): string {
  return customProviderSync(id)?.label ?? providerLabel(id) ?? id;
}

export function remoteNeed(provider: string, model?: string | null): RemoteNeed {
  if ((REMOTE_AGENTS as readonly string[]).includes(provider)) {
    const routed = !!model && [HARNESS_SOURCE_PREFIX, HERMES_SOURCE_PREFIX].some((p) => model.startsWith(p));
    if (!routed) return { kind: "agentLogin", agent: provider };
    const source = routedSelection(model);
    // Rust refuses an unreadable selection, and "default" or no model.
    if (!source || !source.model.trim() || source.model === "default" || !isRemoteApiProvider(source.provider)) return { kind: "unsupported" };
    return { kind: "routedAgent", agent: provider, api: source.provider };
  }
  return isRemoteApiProvider(provider) ? { kind: "kit", api: provider } : { kind: "unsupported" };
}

/** Why it can't run there, and what fixes it. */
export type RemoteBlock = { why: string; fix: "install" | "signIn" | "key" | "unsupported" | "model" | "verify" };

/** Why `provider` (with `model`, when known) can't run on a machine whose
 *  last check found `setup`, or null. No status yet → null: the caller says
 *  "checking". Without a model, a CLI agent is judged on its own login, the
 *  route a start takes without one. */
export function remoteRunBlocked(
  setup: Pick<MachineStatus["setup"], "agents" | "apiKeys"> | null | undefined,
  provider: string,
  model?: string | null,
): RemoteBlock | null {
  if (!setup) return null;
  const label = sourceLabel(provider);
  const need = remoteNeed(provider, model);
  if (need.kind === "unsupported") return { why: `${label} can't run there yet`, fix: "unsupported" };
  if (need.kind !== "kit") {
    const agent = setup.agents?.find((a) => a.id === need.agent);
    // No row: the machine doesn't report this agent, so it can't run it.
    // parse_inventory validates complete sets. Legacy hosts always report four.
    if (!agent && setup.agents?.length === 4) {
      return { why: `Update the Run host to use ${label} there`, fix: "verify" };
    }
    if (!agent) return { why: `${label} can't run there yet`, fix: "install" };
    if (!agent.version) return { why: `${label} isn't installed there`, fix: "install" };
    if (need.kind === "agentLogin") {
      if (agent.state === "unknown") return { why: `${label} login unverified`, fix: "verify" };
      if (!agent.signedIn && need.agent === "hermes") {
        return { why: "Hermes has no model key there. Run `hermes model` on that machine", fix: "signIn" };
      }
      if (!agent.signedIn) return { why: `${label} isn't signed in there`, fix: "signIn" };
      if (need.agent === "codex") {
        if (!agent.accountHint) return { why: "Codex account unverified", fix: "verify" };
        if (model && model !== "default" && agent.models?.length && !agent.models.includes(model)) {
          return { why: `${model} isn't in this machine’s Codex catalog`, fix: "model" };
        }
      }
    }
  }
  if (need.kind !== "agentLogin" && setup.apiKeys && !setup.apiKeys.includes(need.api)) {
    if (isCustomProvider(need.api)) return { why: `Choose ${sourceLabel(need.api)} for this machine`, fix: "key" };
    return { why: `Authorize a ${sourceLabel(need.api)} key for this machine`, fix: "key" };
  }
  return null;
}
