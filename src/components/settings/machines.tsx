import { useEffect, useId, useRef, useState } from "react";
import { machineCheck, machineInstallHost, machineLabel, machineRemove, machineSave, machinesList, subscribeMachines, type Machine, type MachineStatus, type MachineConnectionMethod } from "../../ipc/machines";
import { errMessage } from "../../errors";
import { refreshMachineStatus } from "../../machineStatus";
import { helperOutdated, updateMachineHelper } from "../../machineHelperUpdate";
import { GhostButton, SettingBlock } from "./controls";
import { DeleteIcon, MachineIcon, TailscaleIcon, ThisMacIcon } from "../../icons";
import { CloudIcon } from "./icons";
import { MachineSetup } from "./MachineSetup";
import { AddMachineDialog } from "../AddMachineDialog";
import { MachineSshFields } from "./MachineSshFields";
import { canConnectSshAddress, withSshHost } from "./machineSshAddress";
import { GithubBotKey, MachineGithubBot } from "./MachineGithubBot";
import { githubBotLine } from "./githubBotLine";
import "./machines.css";
import { GAP } from "../../gap";

type ConnectionKind = "cloud" | "self-hosted" | "tailscale";

function MachineDetails({ machine, workspaceRoot, onEdit, onRemove, disabled, initiallyOpen, onProject, onConnection }: {
  machine: Machine; workspaceRoot: string | null; onEdit: () => void;
  onRemove: () => Promise<void>; disabled: boolean; initiallyOpen: boolean;
  onProject: (path: string) => Promise<void>;
  onConnection: (host: string) => Promise<void>;
}) {
  const [setupOpen, setSetupOpen] = useState(initiallyOpen);
  const [status, setStatus] = useState<MachineStatus | null>(null);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const [revision, setRevision] = useState(0);
  const checkout = machine.checkouts?.[workspaceRoot ?? ""];
  useEffect(() => {
    let live = true;
    setChecking(true);
    setError("");
    machineCheck(machine.id, workspaceRoot)
      .then((value) => { if (live) setStatus(value); })
      .catch((reason) => { if (live) { setError(errMessage(reason)); setStatus(null); } })
      .finally(() => { if (live) setChecking(false); });
    return () => { live = false; };
  }, [machine.id, machine.sshHost, checkout, workspaceRoot, revision]);
  const caption = error || (installing && helperOutdated(status) ? "Updating Klide helper…" : checking ? "Checking…" : status?.setup.host === "outdated" && status.setup.connection === "connected" ? "Klide helper update needed" : status?.ready ? "Ready" : status?.caption ?? "Not checked");
  // From the check, not the form's copy: a toggle re-checks and this follows.
  const githubLine = !checking ? githubBotLine(status?.setup.githubBot, status?.setup.githubBotRepo) : null;
  function check() { setRevision((r) => r + 1); refreshMachineStatus(machine.id, workspaceRoot, { force: true }); }
  // An older helper is updated as soon as the check sees it, the same as a
  // pick in "Where it runs": nothing to find, nothing to press. A failure is
  // said once (toast) and the row's Update button asks again.
  // Once per opening of this page, so a helper that stays behind (a branch
  // build with nothing published) is not installed again and again.
  const outdated = !checking && helperOutdated(status);
  const autoUpdated = useRef(false);
  useEffect(() => {
    if (!outdated || installing || autoUpdated.current) return;
    autoUpdated.current = true;
    void update(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outdated]);
  async function update(retry = true) {
    setInstalling(true);
    try { if (await updateMachineHelper(machine, workspaceRoot, { retry })) setRevision((r) => r + 1); }
    finally { setInstalling(false); }
  }
  async function install(chooseFile = false): Promise<boolean> {
    setInstalling(true); setInstallError("");
    try {
      if (!await machineInstallHost(machine.id, { chooseBinary: chooseFile })) return false;
      setRevision((r) => r + 1);
      refreshMachineStatus(machine.id, workspaceRoot, { force: true });
      return true;
    } catch (reason) { setInstallError(errMessage(reason)); return false; }
    finally { setInstalling(false); }
  }
  return <article className="klide-machine-entry">
    <div className="klide-machine-row">
      <span className="klide-machine-glyph"><MachineIcon size={20} /></span>
      <div className="klide-machine-name"><h3>{machineLabel(machine)}</h3><code>{machine.sshHost}</code>{githubLine && <span>{githubLine}</span>}</div>
      <span className="klide-machine-state" data-tone={error ? "bad" : checking ? "quiet" : status?.ready ? "ok" : "warn"} role="status">{caption}</span>
      <div className="klide-machine-row-actions">
        {outdated && status?.setup.host === "outdated" && !installing && <GhostButton disabled={disabled} onClick={() => { void update(); }}>Update</GhostButton>}
        <GhostButton disabled={disabled || installing} onClick={() => setSetupOpen((open) => !open)}>{setupOpen ? "Hide setup" : status?.ready ? "Manage" : "Continue setup"}</GhostButton>
        <button type="button" className="klide-button klide-button-ghost klide-machine-delete-button" aria-label="Delete machine" title="Delete machine" disabled={disabled || installing} onClick={() => setConfirmRemove(true)}><DeleteIcon size={16} /></button>
      </div>
    </div>
    {confirmRemove && <div className="klide-machine-delete-confirm klide-machine-confirm" role="alert">
      Delete {machineLabel(machine)} from Klide? This removes the saved connection. Files and tasks on the remote machine are kept.
      <div className="klide-machine-actions"><GhostButton disabled={disabled || installing} onClick={() => { void onRemove(); }}>Delete machine</GhostButton><GhostButton disabled={disabled} onClick={() => setConfirmRemove(false)}>Cancel</GhostButton></div>
    </div>}
    {setupOpen && <><MachineSetup machine={machine} status={status} checking={checking || installing} workspaceRoot={workspaceRoot} onCheck={check} onInstall={() => install()} onProject={onProject} onConnection={onConnection} onClose={() => setSetupOpen(false)} /><MachineGithubBot machine={machine} status={status} workspaceRoot={workspaceRoot} disabled={disabled || installing || checking} onCheck={check} /><div className="klide-machine-management-actions"><GhostButton disabled={disabled || installing} onClick={onEdit}>Edit machine</GhostButton><button type="button" className="klide-button klide-button-ghost" aria-expanded={detailsOpen} aria-controls={detailsId} onClick={() => setDetailsOpen((open) => !open)}>{detailsOpen ? "Hide advanced details" : "Advanced details"}</button></div></>}
    {installError && <p className="klide-machine-message" role="alert">{installError}</p>}
    <div id={detailsId} hidden={!detailsOpen} className="klide-machine-details">
      <div className="klide-machine-details-body">
        <p>Tasks run on this machine and keep going when your Mac is off. The machine must stay on. Each conversation picks its agent and model; the machine supplies its Claude login or API keys.</p>
        <p>Klide downloads a matching, checksum-verified native helper and installs it over SSH. Active tasks prevent an update. Advanced: choose a binary for this app revision if you have downloaded it separately.</p>
        <GhostButton disabled={disabled || installing} onClick={() => { void install(true); }}>Choose downloaded host binary…</GhostButton>

        <div className="klide-machine-detail-heading"><span>SSH{GAP}Claude Code</span><GhostButton disabled={checking || disabled} onClick={() => { setRevision((r) => r + 1); refreshMachineStatus(machine.id, workspaceRoot, { force: true }); }}>{checking ? "Checking…" : "Check connection"}</GhostButton></div>
        {error && <p role="alert">{error}</p>}
        {!checking && !error && status?.facts.map((fact) => <div className="klide-machine-fact" key={fact.label}>
          <span>{fact.label}</span><span data-tone={fact.tone}>{fact.value}</span>
          {fact.fix && <div className="klide-machine-fix"><code>{fact.fix}</code><GhostButton onClick={() => { void navigator.clipboard.writeText(fact.fix!).catch((reason) => setError(errMessage(reason))); }}>Copy fix</GhostButton></div>}
        </div>)}
        {status?.checkout && <div className="klide-machine-fact"><span>Remote checkout</span><code>{status.checkout}</code></div>}
      </div>
    </div>
  </article>;
}

function MachineEditor({ machine, workspaceRoot, onSave, onCancel, busy, connection }: {
  machine: Machine | null; workspaceRoot: string | null; connection: ConnectionKind;
  onSave: (machine: Machine, creating: boolean) => Promise<void>; onCancel: () => void; busy: boolean;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    formRef.current?.scrollIntoView({ block: "nearest" });
    formRef.current?.querySelector<HTMLInputElement>("input")?.focus();
  }, []);
  const [id] = useState(machine?.id ?? `machine-${crypto.randomUUID()}`);
  const [label, setLabel] = useState(machine?.label ?? "");
  const [host, setHost] = useState(machine?.sshHost ?? "");
  const [checkout, setCheckout] = useState(workspaceRoot ? machine?.checkouts?.[workspaceRoot] ?? "" : "");
  return <SettingBlock title={machine ? "Edit machine" : "Add machine"}>
    <form ref={formRef} className="klide-machine-form" onSubmit={(event) => {
      event.preventDefault();
      if (!canConnectSshAddress(host)) return;
      const checkouts = { ...machine?.checkouts };
      if (workspaceRoot) {
        if (checkout.trim()) checkouts[workspaceRoot] = checkout.trim();
        else delete checkouts[workspaceRoot];
      }
      void onSave({ id: id.trim(), label: label.trim() || host.trim(), sshHost: host.trim(), checkouts }, !machine);
    }}>
      {!machine && <div className="klide-machine-form-context">{connection === "tailscale" ? <><TailscaleIcon size={22} /><span>Connect over Tailscale</span></> : connection === "cloud" ? <><CloudIcon /><span>Connect a cloud machine</span></> : <><MachineIcon size={22} /><span>Connect a self-hosted machine</span></>}</div>}
      <MachineSshFields value={host} onChange={setHost} disabled={busy} />
      <label>Display name (optional)<input className="klide-field" style={{ display: "block", width: "100%" }} disabled={busy} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="My server" /></label>
      {connection === "tailscale" && <p className="klide-machine-hint">Connect this Mac and the remote machine to your Tailscale network, then enter the machine’s Tailscale IP or name. Klide connects using SSH.</p>}
      <p className="klide-machine-hint">Use an SSH alias from ~/.ssh/config for custom ports and keys. The next steps guide you through connection, installation and sign-in. You can save this setup while the machine is offline.</p>
      <details><summary>Advanced</summary>{machine && <p>Machine ID: <code>{id}</code></p>}
      {workspaceRoot ? <label>Remote checkout for {workspaceRoot}<input className="klide-field" style={{ display: "block", width: "100%" }} disabled={busy} value={checkout} onChange={(e) => setCheckout(e.target.value)} placeholder={`~/code/${workspaceRoot.split("/").filter(Boolean).pop()}`} /><span>Leave blank to use ~/code/&lt;workspace name&gt;. You can clone it during setup.</span></label> : <p>Open a workspace to configure its remote checkout.</p>}</details>
      <div style={{ display: "flex", gap: 8 }}><button type="submit" className="klide-button klide-button-secondary" disabled={busy || !canConnectSshAddress(host)}>{busy ? "Saving…" : machine ? "Save changes" : "Continue"}</button><GhostButton disabled={busy} onClick={onCancel}>Cancel</GhostButton></div>
    </form>
  </SettingBlock>;
}

export function MachinesSection({ workspaceRoot }: { workspaceRoot: string | null }) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Machine | null | undefined>(undefined);
  const [setupMachine, setSetupMachine] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [connection, setConnection] = useState<ConnectionKind>("cloud");
  const [initialMethod, setInitialMethod] = useState<MachineConnectionMethod | undefined>();
  const cannotAdd = loading || busy || editing !== undefined || !!error;
  useEffect(() => subscribeMachines(() => setReload((value) => value + 1)), []);
  function add(kind?: ConnectionKind) { setConnection(kind ?? "cloud"); setInitialMethod(kind === "tailscale" ? "tailscale" : kind ? "ssh" : undefined); setEditing(null); }
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError("");
    machinesList().then((list) => { if (live) setMachines(list); })
      .catch((reason) => { if (live) setError(errMessage(reason)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [reload]);
  async function save(machine: Machine, creating: boolean) {
    setBusy(true); setError("");
    try {
      setMachines(await machineSave(machine, creating));
      refreshMachineStatus(machine.id, workspaceRoot, { force: true });
      setEditing(undefined);
      if (creating) setSetupMachine(machine.id);
    } catch (reason) { setError(errMessage(reason)); }
    finally { setBusy(false); }
  }
  async function remove(id: string) {
    setBusy(true); setError("");
    try { setMachines(await machineRemove(id)); }
    catch (reason) { setError(errMessage(reason)); }
    finally { setBusy(false); }
  }
  return <div className="klide-machines">
    <SettingBlock title="Your machines" action={<GhostButton disabled={cannotAdd} onClick={() => add()}>Add machine</GhostButton>}>
      <p className="klide-machine-intro">Choose where your agents work. Your files and logins stay on each machine.</p>
      <div className="klide-machine-list">
        <div className="klide-machine-row klide-machine-local">
          <span className="klide-machine-glyph"><ThisMacIcon size={20} /></span>
          <div className="klide-machine-name"><h3>This Mac</h3><span>Your local workspace</span></div>
          <span className="klide-machine-state" data-tone="quiet">Local</span>
        </div>
        {machines.map((machine) => <MachineDetails key={machine.id + workspaceRoot} machine={machine} workspaceRoot={workspaceRoot} initiallyOpen={setupMachine === machine.id} onProject={async (path) => { if (!workspaceRoot) return; setMachines(await machineSave({ ...machine, checkouts: { ...machine.checkouts, [workspaceRoot]: path } }, false)); refreshMachineStatus(machine.id, workspaceRoot, { force: true }); }} onConnection={async (sshHost) => { setMachines(await machineSave(withSshHost(machine, sshHost), false)); refreshMachineStatus(machine.id, workspaceRoot, { force: true }); }} onEdit={() => { setConnection("cloud"); setEditing(machine); }} onRemove={() => remove(machine.id)} disabled={busy || editing !== undefined} />)}
        {loading && <p className="klide-machine-message" role="status">Loading machines…</p>}
        {!loading && !error && machines.length === 0 && <p className="klide-machine-message">No remote machines connected yet.</p>}
      </div>
      {error && <div className="klide-machine-confirm" role="alert">{error} <GhostButton disabled={busy || editing !== undefined} onClick={() => setReload((value) => value + 1)}>Reload</GhostButton></div>}
      <p className="klide-machine-footnote">Select a machine in “Where it runs” before starting a conversation. Claude Code, Codex, OpenCode and Vibe use their logins on that machine. Kit uses the API keys authorized there.</p>
    </SettingBlock>

    <SettingBlock title="GitHub">
      <GithubBotKey onChange={() => setReload((value) => value + 1)} />
    </SettingBlock>

    <SettingBlock title="Connect a machine">
      <div className="klide-machine-options">
        <article className="klide-machine-option">
          <span className="klide-machine-option-icon"><CloudIcon /></span>
          <div className="klide-machine-option-copy"><h3>Cloud</h3><p>A Linux server from your cloud provider, ready when you need it.</p></div>
          <GhostButton disabled={cannotAdd} onClick={() => add("cloud")}>Connect</GhostButton>
        </article>
        <article className="klide-machine-option">
          <span className="klide-machine-option-icon"><MachineIcon size={26} /></span>
          <div className="klide-machine-option-copy"><h3>Self-hosted</h3><p>Your own Mac, Windows computer, home server, or machine on your network.</p></div>
          <GhostButton disabled={cannotAdd} onClick={() => add("self-hosted")}>Connect</GhostButton>
        </article>
      </div>
    </SettingBlock>

    <SettingBlock title="Private network (VPN)">
      <article className="klide-machine-vpn">
        <div className="klide-machine-tailscale"><TailscaleIcon size={42} /></div>
        <div><h3>Tailscale</h3><p>Reach a cloud or self-hosted machine through your private network. Use its Tailscale IP or machine name as the SSH address.</p></div>
        <GhostButton disabled={cannotAdd} onClick={() => add("tailscale")}>Connect via Tailscale</GhostButton>
      </article>
    </SettingBlock>

    {editing === null && <AddMachineDialog workspaceRoot={workspaceRoot} onSaved={setMachines} onClose={() => setEditing(undefined)} initialMethod={initialMethod} />}
    {editing != null && <MachineEditor key={(editing?.id ?? "new") + workspaceRoot + connection} machine={editing} connection={connection} workspaceRoot={workspaceRoot} onSave={save} onCancel={() => { setEditing(undefined); setError(""); }} busy={busy} />}
  </div>;
}
