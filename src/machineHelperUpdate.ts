// A Remote machine whose Klide helper is older than this app is updated when a
// conversation goes to it, not sent to Settings: picking it in "Where it runs",
// or a project that remembers it, installs this revision's helper — the way an
// editor's remote server follows the editor. Only an update: a machine with no
// helper yet is set up in Settings › Machines, where setup asks for it. The
// install itself refuses while a Run is live there (`ptyd install`).
import { machineInstallHost, machineLabel, type Machine, type MachineStatus } from "./ipc/machines";
import { recheckMachineStatus, lastKnownStatus } from "./machineStatus";
import { dismissToast, pushToast } from "./toast";
import { errMessage } from "./errors";

const running = new Map<string, Promise<MachineStatus | null>>();
/** Machines whose automatic update failed: asked again only on a pick. */
const failed = new Set<string>();

/** Reached, answered, and only its helper is behind this app. */
export function helperOutdated(status: MachineStatus | null | undefined): boolean {
  return !!status && status.setup.connection === "connected" && status.setup.host === "outdated";
}

/**
 * Install this revision's helper on `machine`, then ask it again. Resolves to
 * its fresh status, or null when the update failed (said once, as a toast with
 * a way to Settings). Concurrent asks share one install. `retry` is a person's
 * pick: an automatic ask does not repeat a failure on its own.
 */
export function updateMachineHelper(
  machine: Pick<Machine, "id" | "label">,
  workspaceRoot: string | null,
  opts: { retry?: boolean; onOpenSettings?: () => void } = {},
): Promise<MachineStatus | null> {
  const existing = running.get(machine.id);
  if (existing) return existing;
  if (failed.has(machine.id) && !opts.retry) return Promise.resolve(null);
  failed.delete(machine.id);
  const label = machineLabel(machine);
  const note = pushToast(`Updating Klide on ${label}…`, { tone: "info", duration: 0 });
  const job = machineInstallHost(machine.id)
    .then(async () => {
      dismissToast(note);
      pushToast(`${label} is up to date`, { tone: "success" });
      return lastKnownStatus(await recheckMachineStatus(machine.id, workspaceRoot));
    })
    .catch((e) => {
      dismissToast(note);
      failed.add(machine.id);
      pushToast(`Couldn't update Klide on ${label}: ${errMessage(e)}`, {
        tone: "warn",
        duration: 10_000,
        action: opts.onOpenSettings ? { label: "Set up machine", run: opts.onOpenSettings } : undefined,
      });
      return null;
    })
    .finally(() => running.delete(machine.id));
  running.set(machine.id, job);
  return job;
}
