import { useEffect, useId, useState, type PointerEvent } from "react";
import { Key } from "@phosphor-icons/react";
import { machineCopyOpenCodeGo, machineKeySync, REMOTE_AGENTS, type Machine, type MachineSetupAction, type MachineStatus } from "../../ipc/machines";
import { delegateLabel, type DelegateId } from "../../delegates";
import { isBuiltinProviderId, providerLabel } from "../../agent/providerCatalog";
import { errMessage } from "../../errors";
import { GhostButton } from "./controls";
import { ProviderLogo } from "../ai/icons";

const AGENT_ACTIONS: Partial<Record<DelegateId, { install: MachineSetupAction | null; signIn: MachineSetupAction }>> = {
  "claude-code": { install: "prepare", signIn: "signIn" },
  codex: { install: "installCodex", signIn: "signInCodex" },
  opencode: { install: "installOpencode", signIn: "signInOpencode" },
  vibe: { install: "installVibe", signIn: "signInVibe" },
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
  const [copying, setCopying] = useState(false);
  const [copyResult, setCopyResult] = useState<{ message: string; error?: boolean } | null>(null);
  const busy = disabled || copying;
  const agents = REMOTE_AGENTS.map((id) => {
    const found = status?.setup.agents?.find((agent) => agent.id === id);
    const state = found?.state ?? (found ? !found.version ? "missing" : found.signedIn ? "ready" : "needsLogin"
      : id === "claude-code" ? status?.setup.claude ?? "unknown" : "unknown");
    return { id, state, version: found?.version };
  });
  async function copyOpenCodeGo() {
    setCopyResult(null);
    setCopying(true);
    try {
      await machineCopyOpenCodeGo(machine.id);
      setCopyResult({ message: "OpenCode Go credential copied from this Mac." });
      onCheck();
    } catch (reason) {
      setCopyResult({ message: errMessage(reason), error: true });
    } finally {
      setCopying(false);
    }
  }
  return <div className="klide-machine-credentials" data-session={disabled}>
    <header className="klide-machine-credentials-heading">
      <h3>Model credentials</h3>
      <p>Sign in to use an agent’s own models, or sync API keys from your Mac.</p>
    </header>
    <section className="klide-machine-credential-card" aria-label="Agent accounts">
      <div className="klide-machine-credential-heading"><h4>Agent accounts</h4><span className="klide-machine-agent-count">{agents.filter((agent) => agent.state === "ready").length} of {agents.length} signed in</span></div>
      {agents.map((agent) => <div className="klide-machine-agent-row" key={agent.id}>
        <span className="klide-machine-agent-logo" aria-hidden="true"><ProviderLogo id={agent.id} size={22} /></span>
        <div className="klide-machine-agent-copy">
          <strong>{delegateLabel(agent.id)}</strong>
          {agent.version && <span>{agent.version}</span>}
        </div>
        <span className="klide-machine-credential-status" data-tone={agent.state === "ready" ? "ok" : "quiet"}>
          {agent.state === "ready" ? "Signed in" : agent.state === "missing" ? "Not installed" : agent.state === "needsLogin" ? "Not signed in" : "Not checked"}
        </span>
        {agent.state === "missing" && (agent.id === "claude-code" || unix) && AGENT_ACTIONS[agent.id]?.install && <button type="button" className="klide-button klide-button-ghost" disabled={busy}
          aria-label={`Install ${delegateLabel(agent.id)}`} onClick={() => onAction(AGENT_ACTIONS[agent.id]!.install!)}>Install</button>}
        {(agent.id === "claude-code" || unix) && agent.state !== "ready" && agent.state !== "missing" && <button type="button" className="klide-button klide-button-ghost" disabled={busy}
          aria-label={`Sign in to ${delegateLabel(agent.id)}`}
          onClick={() => onAction(AGENT_ACTIONS[agent.id]!.signIn)}>Sign in</button>}
        {agent.id === "opencode" && unix && agent.version?.startsWith("1.") && <div className="klide-machine-opencode-copy">
          <GhostButton disabled={busy} onClick={() => void copyOpenCodeGo()}>
            {copying ? "Copying…" : "Copy OpenCode Go key from this Mac"}
          </GhostButton>
          {copyResult && <p role={copyResult.error ? "alert" : "status"}>{copyResult.message}</p>}
        </div>}
      </div>)}
    </section>
    {!disabled && <KeySync machine={machine} status={status} disabled={busy} onProtect={() => onAction("protectKeys")} onCheck={onCheck} />}
  </div>;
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
  // The secret wall that guards synced keys is Linux-only for now.
  const supported = status?.target?.os === "linux";
  const protectedKeys = setup?.wall === "ready";
  // The live check is the truth (the machine prop is the form's copy and can
  // lag); a toggle just made holds until the next check lands.
  const [toggled, setToggled] = useState<boolean | null>(null);
  useEffect(() => setToggled(null), [setup?.keySync]);
  const syncing = toggled ?? (setup?.keySync ? setup.keySync !== "off" : !!machine.syncKeys);
  const keys = (setup?.apiKeys ?? []).map((id) => ({ id, label: providerLabel(id) ?? id }));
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
        {!supported ? <p>Key sync is available on Linux machines.</p>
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
