import { useEffect, useState } from "react";
import { CLI_DEFAULT_MODEL, isAutoProvider, isDelegateProvider, providerName } from "../agent/providers";
import { routedSelection } from "../agent/harnessSource";
import type { ProviderId } from "../agent/types";
import { isRemoteApiProvider, machineLabel, REMOTE_AGENTS, type Machine, type MachineStatus } from "../ipc/machines";
import { machineBlock, machineChoice, verifyMachineChoice } from "../machineChoice";
import { remoteRunBlocked } from "../machineReadiness";
import { recheckMachineStatus, type MachineCheck } from "../machineStatus";
import { updateMachineHelper } from "../machineHelperUpdate";
import { MachineIcon, ThisMacIcon } from "../icons";
import { KIT_NAME, KIT_ROLE } from "../agent/kit";
import { KlideMark, ProviderLogo } from "./ai/icons";
import { ModelPicker } from "./ai/ModelPicker";
import { ScheduleSelect, type ScheduleSelectOption } from "./ScheduleSelect";
import "./scanRunner.css";
import { GAP, spaced } from "../gap";

function scanBlock(status: MachineStatus, provider: string, model: string) {
  const { setup } = status;
  if (setup.connection !== "connected") return status.caption || "Connection unavailable";
  if (status.target && status.target.os !== "linux") return "Remote schedules need a Linux machine.";
  if (!setup.scheduleReports) return "Update the helper to read scan reports.";
  if (setup.clock !== "running") return "The scheduler is unavailable. Check Settings → Machines.";
  if (!status.checkout || setup.project === "missing") return "Set up this project in Settings → Machines.";
  if (isRemoteApiProvider(provider) && !setup.apiKeys?.includes(provider)) return "Choose an authorized API provider or a CLI agent.";
  return machineBlock(status, provider, model);
}

// Keep the answer the user saw until they recheck. On save, compare a fresh
// check against that exact account, host, checkout, runner and model.
export function useScanMachine(id: string | null, root: string, provider: ProviderId, model: string) {
  const [snapshot, setSnapshot] = useState<{ id: string; root: string; attempt: number; check?: MachineCheck }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!id) { setSnapshot(undefined); return; }
    let live = true;
    void recheckMachineStatus(id, root).then(check => {
      if (live) setSnapshot({ id, root, attempt, check });
    });
    return () => { live = false; };
  }, [id, root, attempt]);
  const check = snapshot && snapshot.id === id && snapshot.root === root && snapshot.attempt === attempt ? snapshot.check : null;
  const status = check?.state === "done" ? check.status : null;
  const blocked = !id ? null : status ? scanBlock(status, provider, model)
    : check?.state === "failed" ? check.error : "Checking the machine…";
  return {
    status, blocked, checking: !!id && !check, retry: () => setAttempt(n => n + 1),
    async verify() {
      if (!id) return;
      if (blocked || !status) throw new Error(blocked || "Check the machine again.");
      const fresh = await verifyMachineChoice(machineChoice(status, root, provider, model));
      const issue = scanBlock(fresh, provider, model);
      if (issue) throw new Error(issue);
    },
  };
}

type Props = {
  runOn: string; machines: Machine[]; fixed: boolean; root: string;
  machine: ReturnType<typeof useScanMachine>; provider: ProviderId; model: string;
  agents: ScheduleSelectOption[]; models: string[]; busy: boolean; dialog: HTMLDialogElement | null;
  onMachine: (id: string) => void; onProvider: (id: ProviderId) => void; onModel: (model: string) => void; onRetry: () => void;
};

export function ScanRunner({ runOn, machines, fixed, root, machine, provider, model, agents, models,
  busy, dialog, onMachine, onProvider, onModel, onRetry }: Props) {
  const remote = runOn !== "local";
  const host = machines.find(m => m.id === runOn);
  const { status, blocked, checking } = machine;
  const [updating, setUpdating] = useState(false);
  const [manual, setManual] = useState(false);
  const cli = isDelegateProvider(provider);
  const runner = cli ? provider : "kit";
  const setup = status?.setup;
  const providers = agents.filter(a => !isDelegateProvider(a.value as ProviderId) &&
    (!remote || (isRemoteApiProvider(a.value) && setup?.apiKeys?.includes(a.value))));
  const kitProvider = providers.find(p => isRemoteApiProvider(p.value)) ?? providers[0];
  const runners: ScheduleSelectOption[] = agents.filter(a => remote
    ? REMOTE_AGENTS.some(id => id === a.value) : isDelegateProvider(a.value as ProviderId)).map(a => {
    const issue = remoteRunBlocked(setup, a.value, CLI_DEFAULT_MODEL);
    return { ...a, group: "CLI agents", description: issue?.why ?? (remote ? "Signed in on " + (host ? machineLabel(host) : runOn) : "Uses your CLI login"), disabled: !!issue };
  });
  runners.unshift({ value: "kit", label: KIT_NAME, icon: <KlideMark size={18} />, description: providers.length ? `${KIT_ROLE}, on the model you choose` : "Authorize an API key in Machines", disabled: !providers.length });
  const canEnterId = remote && !cli && providers.some(p => p.value === provider);
  const selected = setup?.agents?.find(a => a.id === provider);
  const needsUpdate = setup?.connection === "connected" && status?.target?.os === "linux" && !setup.scheduleReports;
  const controls = { compact: true, disabled: busy || updating, portalContainer: dialog };
  const hint = !remote ? "Keep this Mac awake and logged in. Klide can be closed."
    : cli ? [selected?.accountHint && spaced(selected.accountHint), "Uses the machine’s CLI login while this Mac sleeps."].filter(Boolean).join(GAP)
    : "Uses the machine’s API key while this Mac sleeps.";
  return <section className="scan-execution" aria-label="Scan execution">
    <div className="scan-runner">
      <div className="scheduled-task-row"><span>Run on</span>
        <ScheduleSelect {...controls} label="Run on" value={runOn} disabled={fixed || controls.disabled} onChange={id => { setManual(false); onMachine(id); }}
          options={[{ value: "local", label: "This Mac", description: "Keep it awake overnight", icon: <ThisMacIcon size={16} /> },
            ...machines.map(m => ({ value: m.id, label: machineLabel(m), description: "Check its scheduler and agents", icon: <MachineIcon size={16} /> }))]} />
      </div>
      <div className="scheduled-task-row"><span>Runner</span>
        <ScheduleSelect {...controls} label="Runner" value={runner} disabled={controls.disabled || (remote && !status)}
          options={runners} onChange={value => {
            if (value !== runner) { setManual(false); onProvider((value === "kit" ? kitProvider.value : value) as ProviderId); }
          }} />
      </div>
      {!cli && <div className="scheduled-task-row"><span>Provider</span>
        <ScheduleSelect {...controls} label="Provider" value={provider} options={providers} disabled={controls.disabled || !providers.length}
          onChange={id => { setManual(false); onProvider(id as ProviderId); }} />
      </div>}
      {remote && cli ? <div className="scheduled-task-row"><span>CLI model</span>
        <ScheduleSelect {...controls} label="CLI model" value={model}
          options={[{ value: CLI_DEFAULT_MODEL, label: "CLI default" },
            ...Array.from(new Set([...(selected?.models ?? []), model])).filter(m => m && m !== CLI_DEFAULT_MODEL).map(m => ({ value: m, label: routedSelection(m)?.model ?? m }))]}
          disabled={controls.disabled || (!selected?.models?.length && model === CLI_DEFAULT_MODEL)} onChange={onModel} />
      </div> : !isAutoProvider(provider) && <div className="scheduled-task-row">
        <span>{cli ? "CLI model" : "Model"}
          {canEnterId && <button className="scan-text-action" type="button" disabled={controls.disabled} onClick={() => setManual(!manual)}>
            {manual ? "Browse models" : "Enter a model ID"}
          </button>}
        </span>
        {canEnterId && manual ?
          <input autoFocus aria-label="Model ID" value={model} disabled={controls.disabled} onChange={e => onModel(e.target.value.trim())} /> :
        <div className="scan-model" role="group" aria-label="Model">
          <ModelPicker key={provider} provider={provider} model={model} availableModels={models} onChange={onModel}
            direction="down" fluid bareHover disabled={controls.disabled || (remote && !providers.some(p => p.value === provider))} portalContainer={dialog} />
        </div>}
      </div>}
    </div>
    <div className="scan-machine-note" role="status">
      <span>{updating ? "Updating the helper…" : blocked ?? hint}</span>
      {host && !checking && !updating && (needsUpdate ?
        <button type="button" disabled={busy} onClick={async () => {
          setUpdating(true);
          try { await updateMachineHelper(host, root, { retry: true }); } finally { setUpdating(false); onRetry(); }
        }}>Update helper</button> :
        <button type="button" disabled={busy} onClick={onRetry}>Recheck</button>)}
    </div>
  </section>;
}

export function ScanRunnerMark({ provider }: { provider: ProviderId }) {
  return isDelegateProvider(provider) ? <ProviderLogo id={provider} size={16} /> : <KlideMark size={16} />;
}

export function scanRunnerLabel(provider: ProviderId, model: string) {
  const name = providerName(provider);
  if (!isDelegateProvider(provider)) return `Kit${GAP}${name}${GAP}${model}`;
  return model === CLI_DEFAULT_MODEL ? `${name} CLI` : `${name} CLI${GAP}${routedSelection(model)?.model ?? model}`;
}
