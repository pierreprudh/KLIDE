import { providerLabel } from "./agent/providerCatalog";
import type { MachineStatus } from "./ipc/machines";
import { isCustomProvider } from "./customProviders";
import { remoteNeed, remoteRunBlocked, sourceLabel } from "./machineReadiness";
import { checkAtDispatch } from "./machineStatus";
import { moveNetworkError } from "./moveNetwork";
import { GAP, spaced } from "./gap";

/** Snapshot what the user saw. Background checks must never replace a choice. */
export function machineChoice(status: MachineStatus, root: string | null, provider: string, model?: string | null) {
  const need = remoteNeed(provider, model);
  const account = need.kind === "agentLogin"
    ? status.setup.agents?.find((a) => a.id === need.agent)?.accountHint
    : undefined;
  return { id: status.id, host: status.sshHost, checkout: status.checkout, root, provider, model, account };
}
export type MachineChoice = ReturnType<typeof machineChoice>;

export function machinePickerCaption(status: MachineStatus, provider: string, model?: string | null) {
  const reason = machineBlock(status, provider, model);
  if (reason) return reason;
  const os = status.target?.os;
  const system = os && { linux: "Linux", macos: "macOS", windows: "Windows" }[os];
  return system ? `Online ${system}` : "Online";
}

export function machineSource(status: MachineStatus, provider: string, model?: string | null) {
  const need = remoteNeed(provider, model);
  if (need.kind === "unsupported") return null;
  if (need.kind !== "agentLogin") return isCustomProvider(need.api) ? `${sourceLabel(need.api)}${GAP}Self-hosted` : `${sourceLabel(need.api)} API`;
  const agent = status.setup.agents?.find((a) => a.id === need.agent);
  const source = (agent?.accountHint && spaced(agent.accountHint)) || `${providerLabel(provider) ?? provider}${GAP}Account unverified`;
  return provider === "codex" && model && model !== "default" && !agent?.models?.length
    ? `${source}${GAP}Model unverified` : source;
}

export function machineBlock(status: MachineStatus, provider: string, model?: string | null, move = false) {
  const { setup } = status;
  const blocker = remoteRunBlocked(setup, provider, model);
  if (setup.connection === "offline") return (move && moveNetworkError(status)) || status.caption;
  // A machine without any credentials can otherwise report a generic Claude
  // setup issue even when the requested agent is Codex.
  if (!status.ready && !(move && status.projectOnly)) {
    if (setup.host === "ready" && setup.credentials === "needsLogin" && blocker) return blocker.why;
    return status.caption;
  }
  return blocker?.why ?? null;
}

export function choiceChanged(choice: MachineChoice, status: MachineStatus) {
  if (status.id !== choice.id || status.sshHost !== choice.host ||
      (choice.checkout && choice.checkout !== status.checkout)) return "Destination changed. Choose the machine again.";
  if (machineChoice(status, choice.root, choice.provider, choice.model).account !== choice.account) {
    return "Account changed. Choose the machine again.";
  }
  return null;
}

/** Never substitute another host, agent, or billing source on failure. */
export async function verifyMachineChoice(choice: MachineChoice, move = false) {
  const check = await checkAtDispatch(choice.id, choice.root);
  if (check?.state !== "done") throw new Error(check?.state === "failed" ? check.error : "Connection not verified");
  const { status } = check;
  const why = machineBlock(status, choice.provider, choice.model, move) ?? choiceChanged(choice, status);
  if (why) throw new Error(why);
  return status;
}
