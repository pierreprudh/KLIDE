import { isCustomProvider } from "../../customProviders";
import type { MachineSetupAction, MachineStatus } from "../../ipc/machines";
import { machineCredentialsReady } from "./machineSetupSteps";
import { providerLabel } from "../../agent/providerCatalog";
import type { SetupStep } from "./machineSetupSteps";
import { GAP } from "../../gap";

export type ChecklistRow = { step: SetupStep; label: string; caption: string; state: "done" | "waiting" | "needed" | "active" };
export type ChecklistAction = MachineSetupAction | "host";
export function machineGithubState(status: MachineStatus | null): NonNullable<MachineStatus["setup"]["github"]> {
  return status?.setup.github ?? (status?.facts.some((fact) => fact.label === "GitHub" && fact.tone === "ok") ? "ready" : "unknown");
}

export function machineSetupChecklist(status: MachineStatus | null, hasWorkspace: boolean, action: ChecklistAction | null): ChecklistRow[] {
  const setup = status?.setup;
  const connected = setup?.connection === "connected";
  const state = (ready: boolean, known: boolean): ChecklistRow["state"] => ready ? "done" : known ? "needed" : "waiting";
  const github = machineGithubState(status);
  const rows: ChecklistRow[] = [
    { step: "connection", label: "SSH connection", caption: connected ? "Connected" : "Connect machine", state: state(!!connected, !!status) },
    { step: "software", label: "Klide helper", caption: setup?.host === "ready" ? "Installed" : setup?.host === "outdated" ? "Update needed" : connected ? "Not installed" : "Waiting", state: state(setup?.host === "ready", !!connected) },
    { step: "signIn", label: "Credentials", caption: credentialCaption(setup, !!connected), state: state(machineCredentialsReady(status), !!connected) },
    { step: "github", label: "GitHub", caption: setup?.githubScope === "repository" ? github === "ready" ? "Repository key configured" : "Repository access, optional" : github === "ready" ? "Signed in" : github === "needsLogin" ? "Installed, sign in" : github === "missing" ? "Not installed, optional" : "Not checked, optional", state: state(github === "ready", !!connected && github !== "unknown") },
    ...(hasWorkspace ? [{ step: "project" as const, label: "Project", caption: setup?.project === "ready" ? "Ready" : connected ? "Choose folder" : "Waiting", state: state(setup?.project === "ready", !!connected) }] : []),
    { step: "ready", label: "Ready to work", caption: status?.ready ? "All set" : "Setup remaining", state: status?.ready ? "done" : "waiting" },
  ];
  return rows.map((row) => {
    const active = (row.step === "connection" && (action === "connect" || action === "authorize")) ||
      (row.step === "software" && action === "host") ||
      ((action === "prepare" || action === "prepareServer" || action === "prepareServerPrivate") && ((row.step === "software" && row.state !== "done") || (row.step === "signIn" && setup?.claude === "missing") || (row.step === "github" && github === "missing"))) ||
      (row.step === "signIn" && (action === "signIn" || action?.startsWith("signIn") || action?.startsWith("install")) && row.state !== "done") ||
      (row.step === "github" && action === "gitHub" && row.state !== "done") || (row.step === "project" && action === "clone") || (row.step === "ready" && !!action);
    return active ? { ...row, state: "active", caption: row.step === "ready" ? "Finishing…" : row.step === "connection" ? "Connecting…" : action === "prepare" || action === "prepareServer" || action === "prepareServerPrivate" || action === "host" ? "Installing…" : action === "closePublicSsh" ? "Closing public SSH…" : action === "clone" ? "Cloning…" : "Signing in…" } : row;
  });
}

function credentialCaption(setup: MachineStatus["setup"] | undefined, connected: boolean): string {
  if (!connected || !setup) return "Waiting";
  const selfHosted = setup.apiKeys?.filter(isCustomProvider).length ?? 0;
  const keys = (setup.apiKeys?.length ?? 0) - selfHosted;
  const agents = setup.agents?.filter((agent) => agent.signedIn).map((agent) => agent.id === "claude-code" ? "Claude" : providerLabel(agent.id) ?? agent.id);
  const signedIn = agents?.length ? `${agents.join(", ")}, signed in` : setup.claude === "ready" ? "Claude, signed in" : "";
  const api = keys ? `${keys} API key${keys === 1 ? "" : "s"}` : "";
  const models = selfHosted ? `${selfHosted} self-hosted model${selfHosted === 1 ? "" : "s"}` : "";
  return [signedIn, api, models].filter(Boolean).join(GAP) || "Sign in or add an API key";
}
