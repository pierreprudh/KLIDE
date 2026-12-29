import { useEffect, useId, useState, type PointerEvent } from "react";
import { Key } from "@phosphor-icons/react";
import { agentInstallActions, machineKeySync, machineShareEndpoints, REMOTE_AGENTS, type Machine, type MachineSetupAction, type MachineStatus } from "../../ipc/machines";
import { delegateLabel, type DelegateId } from "../../delegates";
import { isBuiltinProviderId } from "../../agent/providerCatalog";
import { isCustomProvider, type CustomProvider } from "../../customProviders";
import { useCustomProviders } from "../../hooks/useCustomProviders";
import { sourceLabel } from "../../machineReadiness";
import { errMessage } from "../../errors";
import { GhostButton } from "./controls";
import { ProviderLogo } from "../ai/icons";

const signInActions: Partial<Record<DelegateId, MachineSetupAction>> = {
  "claude-code": "signIn", codex: "signInCodex", opencode: "signInOpencode", vibe: "signInVibe",
};

function magnifyKeyLogos(event: PointerEvent<HTMLUListElement>) {
  if (event.pointerType === "touch") return;
  for (const badge of event.currentTarget.children) {
    if (!(badge instanceof HTMLElement)) continue;
    const bounds = badge.getBoundingClientRect();
    const offsetX = bounds.left + bounds.width / 2 - event.clientX;
    const offsetY = bounds.top + bounds.height / 2 - event.clientY;
    const proximity = Math.max(0, 1 - Math.hypot(offsetX, offsetY) / 55);
    badge.style.setProperty("--key-logo-scale", String(1 + 0.35 * proximity));
    badge.style.setProperty("--key-logo-lift", `${-5 * proximity}px`);
    badge.style.setProperty("--key-logo-spread", `${offsetX * proximity * 0.2}px`);
  }
}

export function MachineCredentials({ machine, status, disabled, onAction, onCheck }: {
  machine: Machine; status: MachineStatus | null; disabled: boolean;
  onAction: (action: MachineSetupAction) => void; onCheck: () => void;
}) {
  const unix = status?.target?.os !== "windows";
  const custom = useCustomProviders();
  const agents = REMOTE_AGENTS.map((id) => {
    const found = status?.setup.agents?.find((agent) => agent.id === id);
    const state = found?.state ?? (found ? !found.version ? "missing" : found.signedIn ? "ready" : "needsLogin"
      : id === "claude-code" ? status?.setup.claude ?? "unknown" : "unknown");
    return { id, state, version: found?.version };
  });
  return <div className="klide-machine-credentials" data-session={disabled}>
    <header className="klide-machine-credentials-heading">
      <h3>Model credentials</h3>
      <p>Sign in to use an agent’s own models, or sync API keys from your Mac.</p>
    </header>
    <section className="klide-machine-credential-card" aria-label="Agent accounts">
      <div className="klide-machine-credential-heading"><h4>Agent accounts</h4><span className="klide-machine-agent-count">{agents.filter((agent) => agent.state === "ready").length} of {agents.length} ready</span></div>
      {agents.map((agent) => <div className="klide-machine-agent-row" key={agent.id}>
        <span className="klide-machine-agent-logo" aria-hidden="true"><ProviderLogo id={agent.id} size={22} /></span>
        <div className="klide-machine-agent-copy">
          <strong>{delegateLabel(agent.id)}</strong>
          {agent.version && <span>{agent.version}</span>}
        </div>
        <span className="klide-machine-credential-status" data-tone={agent.state === "ready" ? "ok" : "quiet"}>
          {agent.state === "ready" ? (["omp", "hermes", "copilot"].includes(agent.id) ? "CLI-managed" : "Signed in") : agent.state === "missing" ? "Not installed" : agent.state === "needsLogin" ? "Not signed in" : "Not checked"}
        </span>
        {agent.state === "missing" && (agent.id === "claude-code" || unix) && <button type="button" className="klide-button klide-button-ghost" disabled={disabled}
          aria-label={`Install ${delegateLabel(agent.id)}`} onClick={() => onAction(agentInstallActions[agent.id])}>Install</button>}
        {(agent.id === "claude-code" || unix) && signInActions[agent.id] && agent.state !== "ready" && agent.state !== "missing" && <button type="button" className="klide-button klide-button-ghost" disabled={disabled}
          aria-label={`Sign in to ${delegateLabel(agent.id)}`}
          onClick={() => onAction(signInActions[agent.id]!)}>Sign in</button>}
      </div>)}
    </section>
    {!disabled && <KeySync machine={machine} status={status} disabled={disabled} onProtect={() => onAction("protectKeys")} onCheck={onCheck} />}
    {!disabled && <SelfHosted machine={machine} status={status} custom={custom} onCheck={onCheck} />}
  </div>;
}

/** Which of this Mac's self-hosted endpoints the machine may use. Separate
 *  from key sync: a model server often sits on a network of its own, so each
 *  one is chosen by hand. */
export function SelfHosted({ machine, status, custom, onCheck }: {
  machine: Machine; status: MachineStatus | null; custom: readonly CustomProvider[]; onCheck: () => void;
}) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const setup = status?.setup;
  const name = machine.label ?? machine.sshHost;
  // A choice just made holds until the next check answers with the stored one.
  const [picked, setPicked] = useState<string[] | null>(null);
  useEffect(() => setPicked(null), [status]);
  const chosen = picked ?? setup?.endpoints ?? Object.keys(machine.endpoints ?? {});
  const os = status?.target?.os;
  if (custom.length === 0 || (os !== "linux" && os !== "macos")) return null;
  const protectedKeys = setup?.wall === "ready";
  async function share(next: string[]) {
    setWorking(true); setError("");
    try { setPicked(await machineShareEndpoints(machine.id, next)); onCheck(); }
    catch (reason) { setError(errMessage(reason)); }
    finally { setWorking(false); }
  }
  const line = chosen.length === 0 ? "Off" : setup?.endpointSync === "inSync" ? "In sync"
    : setup?.endpointSync === "unavailable" ? "Helper update needed" : setup?.endpointSync === "pending" ? "Update pending" : "On";
  return <section className="klide-machine-credential-card" aria-label="Self-hosted models">
    <div className="klide-machine-credential-heading">
      <h4>Self-hosted models</h4>
      <span className="klide-machine-credential-status" data-tone={line === "In sync" ? "ok" : "quiet"}>{line}</span>
    </div>
    <div className="klide-machine-key-body">
      <p>Agents on {name} can use the models you choose, even while your Mac is off. {name} must be able to reach them.</p>
      {custom.map((endpoint) => {
        const on = chosen.includes(endpoint.id);
        return <div className="klide-machine-key-toggle-row" key={endpoint.id}><label className="klide-machine-key-consent">
          <input type="checkbox" checked={on} disabled={working || (!protectedKeys && !on)}
            onChange={() => { void share(on ? chosen.filter((id) => id !== endpoint.id) : [...chosen, endpoint.id]); }} />
          <span className="klide-machine-endpoint"><span>{endpoint.label}</span><span>{endpoint.baseUrl}</span></span>
        </label></div>;
      })}
      {!protectedKeys && <p className="klide-machine-credential-note">Protect this machine’s key storage first. The address and token are kept there.</p>}
      {setup?.endpointSync === "pending" && chosen.length > 0 && <>
        <p>An endpoint on this Mac changed since you sent it to {name}.</p>
        <GhostButton disabled={working} onClick={() => { void share(chosen); }}>Send the update</GhostButton>
      </>}
      {working && <p role="status">Trying the model from {name}…</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  </section>;
}

export function KeySync({ machine, status, disabled, onProtect, onCheck }: {
  machine: Machine; status: MachineStatus | null; disabled: boolean;
  onProtect: () => void; onCheck: () => void;
}) {
  const syncDescriptionId = useId();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const setup = status?.setup;
  const name = machine.label ?? machine.sshHost;
  // Linux keeps synced keys behind its secret wall; a macOS helper that can
  // hold them in memory reports its wall "ready" (an older one, "unsupported").
  const os = status?.target?.os;
  const inMemory = os === "macos" && setup?.wall === "ready";
  const supported = os === "linux" || inMemory;
  const protectedKeys = setup?.wall === "ready";
  // The live check is the truth (the machine prop is the form's copy and can
  // lag); a toggle just made holds until the next check lands.
  const [toggled, setToggled] = useState<boolean | null>(null);
  useEffect(() => setToggled(null), [setup?.keySync]);
  const syncing = toggled ?? (setup?.keySync ? setup.keySync !== "off" : !!machine.syncKeys);
  const keys = (setup?.apiKeys ?? []).filter((id) => !isCustomProvider(id)).map((id) => ({ id, label: sourceLabel(id) }));
  const busy = disabled || working;
  async function toggle(enabled: boolean) {
    setWorking(true); setError("");
    try { await machineKeySync(machine.id, enabled); setToggled(enabled); onCheck(); }
    catch (reason) { setError(errMessage(reason)); }
    finally { setWorking(false); }
  }
  const syncLine = !syncing ? "Off" : setup?.keySync === "inSync" ? "In sync" : setup?.keySync === "unavailable" ? "Helper update needed" : setup?.keySync === "pending" ? "Sync pending" : "On";
  return <div className="klide-machine-credentials"><section className="klide-machine-credential-card" aria-label="API key sync">
      <div className="klide-machine-credential-heading">
        <h4>API keys</h4>
        <span className="klide-machine-credential-status" data-tone={syncing && setup?.keySync === "inSync" ? "ok" : "quiet"}>{syncLine}</span>
      </div>
      <div className="klide-machine-key-body">
        {!supported ? <p>{os === "macos" ? `Update the Klide helper on ${name} to sync API keys.` : "Key sync is available on Linux and macOS machines."}</p>
          : !protectedKeys && !syncing ? <>
            <p>Protect this machine’s key storage before syncing API keys from your Mac.</p>
            <GhostButton disabled={busy} onClick={onProtect}>Protect keys on {name}</GhostButton>
            <p className="klide-machine-credential-note">Requires one sudo step on the machine.</p>
          </> : <>
            <div className="klide-machine-key-toggle-row"><label className="klide-machine-key-consent">
              <input type="checkbox" checked={syncing} disabled={busy} aria-describedby={syncDescriptionId} onChange={(event) => { void toggle(event.target.checked); }} />
              <span>Sync this Mac’s API keys</span>
            </label></div>
            <p id={syncDescriptionId}>Tasks on {name} can keep running while your Mac is off. Turning sync off removes the copied keys.</p>
            {inMemory && <p className="klide-machine-credential-note">Kept in the helper’s memory only; after the machine restarts, Klide sends them again when you next use it.</p>}
            {syncing && setup?.keySync === "pending" && <>
              <p>A key on this Mac changed since the last sync. Send the new set to {name} when you’re ready.</p>
              <GhostButton disabled={busy} onClick={() => { void toggle(true); }}>Sync now</GhostButton>
            </>}
          </>}
        {keys.length > 0 && <div className="klide-machine-key-inventory">
          <span>Available on this machine</span>
          <ul role="list" onPointerMove={magnifyKeyLogos}>{keys.map(({ id, label }) => <li key={id} title={label}>
            <span className="klide-machine-key-logo" aria-hidden="true">
              {isBuiltinProviderId(id) ? <ProviderLogo id={id} size={19} /> : <Key size={19} />}
            </span>
            <span className="visual-sr-only">{label}</span>
          </li>)}</ul>
        </div>}
        {syncing && !protectedKeys && setup?.wall === "needsSetup" && <><p role="alert">Protect key storage to let Klide use these keys.</p><GhostButton disabled={busy} onClick={onProtect}>Protect keys on {name}</GhostButton></>}
      </div>
    </section>
    {working && <p role="status">{syncing ? "Removing the keys…" : "Sending the keys…"}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
