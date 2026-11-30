import { useEffect, useState } from "react";
import { machineKeySync, REMOTE_AGENTS, type Machine, type MachineSetupAction, type MachineStatus } from "../../ipc/machines";
import { providerLabel } from "../../agent/providerCatalog";
import { errMessage } from "../../errors";
import { GhostButton } from "./controls";
import type { DelegateId } from "../../delegates";

/**
 * What powers tasks on a machine. Claude Code runs on the machine's own Claude
 * login. With key sync on, the machine keeps a copy of this Mac's API keys —
 * Kit runs on them and Claude Code can be routed to them — refreshed whenever
 * Klide checks the machine and removed when sync is turned off. Keys are only
 * sent once the machine can hide them from the commands agents run there.
 */
/** How each CLI agent is installed and signed in on a machine. Claude Code
 *  comes with "Prepare this machine"; the others install on demand. */
const AGENT_ACTIONS: Partial<Record<DelegateId, { install: MachineSetupAction | null; signIn: MachineSetupAction }>> = {
  "claude-code": { install: "prepare", signIn: "signIn" },
  codex: { install: "installCodex", signIn: "signInCodex" },
  opencode: { install: "installOpencode", signIn: "signInOpencode" },
  vibe: { install: "installVibe", signIn: "signInVibe" },
};

export function MachineCredentials({ machine, status, disabled, onAction, onCheck }: {
  machine: Machine; status: MachineStatus | null; disabled: boolean;
  onAction: (action: MachineSetupAction) => void; onCheck: () => void;
}) {
  const unix = status?.target?.os !== "windows";
  const agents = status?.setup.agents ?? [];
  return <><h3>Model credentials</h3><p>Each conversation picks its agent and model. Agents run on their own login here, or on your synced API keys.</p>
    {/* While an install or sign-in runs, its terminal or form needs the room. */}
    {!disabled && <div className="klide-machine-credential-group">
      <p><strong>Agents</strong></p>
      <ul className="klide-machine-agents">
        {REMOTE_AGENTS.map((id) => {
          const found = agents.find((agent) => agent.id === id);
          const actions = AGENT_ACTIONS[id];
          if (!actions) return null;
          const name = providerLabel(id) ?? id;
          // Claude Code alone before agents were probed: fall back to the old fact.
          const installed = found ? !!found.version : id === "claude-code" && status?.setup.claude !== "missing";
          const signedIn = found ? found.signedIn : id === "claude-code" && status?.setup.claude === "ready";
          const state = !installed ? "not installed" : signedIn ? "signed in" : "installed · not signed in";
          return <li key={id}>
            <span><strong>{name}</strong> · {state}{found?.version ? <span className="klide-machine-agent-version"> {found.version}</span> : null}</span>
            {(id === "claude-code" || unix) && <span className="klide-machine-actions">
              {!installed && actions.install && <GhostButton disabled={disabled} aria-label={`Install ${name}`} onClick={() => onAction(actions.install!)}>Install</GhostButton>}
              {installed && !signedIn && <GhostButton disabled={disabled} aria-label={`Sign in to ${name}`} onClick={() => onAction(actions.signIn)}>Sign in</GhostButton>}
            </span>}
          </li>;
        })}
      </ul>
      <p>Not signed in? An agent can still run on one of your synced keys — pick the key as its model.</p>
    </div>}
    {/* While a sign-in runs, its terminal needs the room. */}
    {!disabled && <KeySync machine={machine} status={status} disabled={disabled} onProtect={() => onAction("protectKeys")} onCheck={onCheck} />}
  </>;
}

/** "Your API keys": the key sync switch and its state. Shown in Credentials
 *  and again on the Ready screen, where a finished setup lands — the switch
 *  must not hide behind a step that is already ticked. */
export function KeySync({ machine, status, disabled, onProtect, onCheck }: {
  machine: Machine; status: MachineStatus | null; disabled: boolean;
  onProtect: () => void; onCheck: () => void;
}) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const setup = status?.setup;
  const name = machine.label ?? machine.sshHost;
  // The secret wall that guards synced keys is Linux-only for now.
  const supported = status?.target?.os === "linux";
  const protectedKeys = setup?.wall === "ready";
  // The live check is the truth (the machine prop is the form's copy and can
  // lag); a toggle just made holds until the next check lands.
  const [toggled, setToggled] = useState<boolean | null>(null);
  useEffect(() => setToggled(null), [setup?.keySync]);
  const syncing = toggled ?? (setup?.keySync ? setup.keySync !== "off" : !!machine.syncKeys);
  const keys = (setup?.apiKeys ?? []).map((id) => providerLabel(id) ?? id);
  const busy = disabled || working;
  async function toggle(enabled: boolean) {
    setWorking(true); setError("");
    try { await machineKeySync(machine.id, enabled); setToggled(enabled); onCheck(); }
    catch (reason) { setError(errMessage(reason)); }
    finally { setWorking(false); }
  }
  const syncLine = !syncing ? "Off." : setup?.keySync === "inSync" ? "In sync with this Mac." : setup?.keySync === "unavailable" ? "Update the Klide helper to sync keys." : setup?.keySync === "pending" ? "Changes waiting to sync." : "On.";
  return <div className="klide-machine-credential-group">
    <p><strong>Your API keys</strong> · {syncLine}{keys.length ? ` On the machine: ${keys.join(", ")}.` : ""}</p>
    {!supported ? <p>Key sync is available on Linux machines for now.</p>
      : !protectedKeys && !syncing ? <>
        <p>First, make the keys unreadable to the commands agents run there. One sudo step on the machine.</p>
        <GhostButton disabled={busy} onClick={onProtect}>Protect keys on {name}</GhostButton>
      </> : <label className="klide-machine-key-consent">
        <input type="checkbox" checked={syncing} disabled={busy} onChange={(event) => { void toggle(event.target.checked); }} />
        {" "}Keep a copy of this Mac's API keys on {name}, so tasks keep running when my Mac is off. Turning this off removes them there.
      </label>}
    {syncing && !protectedKeys && setup?.wall === "needsSetup" && <><p role="alert">Commands there could read the keys, so Klide refuses to run them.</p><GhostButton disabled={busy} onClick={onProtect}>Protect keys on {name}</GhostButton></>}
    {working && <p role="status">{syncing ? "Removing the keys…" : "Sending the keys…"}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
