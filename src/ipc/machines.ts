import mobility from "../../src-tauri/src/delegate/mobility.json";
// Remote machines wire — `machines_list` / `machine_check` (src-tauri/src/machines.rs).
// A Remote machine is an SSH host from ~/.klide/machines.json; a Claude Code
// conversation placed on it streams from its durable Run host.
import { Channel, invoke } from "@tauri-apps/api/core";
import { providerEndpointVars, providerGroup, providerRow } from "../agent/providerCatalog";
import { DELEGATE_IDS } from "../delegates";
import { isCustomProvider } from "../customProviders";

export type MachineFactTone = "ok" | "warn" | "bad" | "quiet";

/** Turn on (push this Mac's keys now) or off (remove them from the machine)
 *  key sync — Rust `machine_key_sync`. Answers the providers now there. */
export function machineKeySync(id: string, enabled: boolean): Promise<{ synced: string[] }> {
  return invoke("machine_key_sync", { id, enabled });
}

/** Set which self-hosted endpoints a machine may use: exactly `endpoints`
 *  (Rust `machine_endpoints.rs`). Rust confirms each new one in a native
 *  dialog, and the machine tries it before it is stored. Answers the ids there. */
export function machineShareEndpoints(id: string, endpoints: string[]): Promise<string[]> {
  return invoke("machine_share_endpoints", { id, endpoints });
}

/** GitHub as klide-bot — Rust `machine_github.rs`. The App key lives in this
 *  Mac's Keychain; the renderer only learns whether one is stored. */
export type GithubBotSettings = { hasKey: boolean; appId: number; defaultAppId: number };
export function githubBotSettings(): Promise<GithubBotSettings> { return invoke("klide_bot_app_settings"); }
/** Rust opens the native file dialog; `false` when the person cancels it. */
export function githubBotChooseKey(): Promise<boolean> { return invoke("klide_bot_app_choose_key"); }
export function githubBotSetAppId(appId: number): Promise<void> { return invoke("klide_bot_app_set_id", { appId }); }
export function githubBotRemoveKey(): Promise<void> { return invoke("klide_bot_app_remove_key"); }
/** What a machine says about GitHub access (Rust `BotStatus`). */
export type GithubBotAnswer = { state: "off" | "ready" | "notInstalled" | "unverified" | "error"; repo?: string; detail?: string };
/** "Opens PRs as klide-bot": on sends this Mac's App key to the machine and
 *  verifies it against the workspace's repository; off removes it. */
export function machineGithubBot(id: string, enabled: boolean, workspaceRoot: string | null): Promise<GithubBotAnswer> {
  return invoke("machine_github_bot", { id, enabled, workspaceRoot });
}

export type Machine = {
  id: string;
  label?: string;
  sshHost: string;
  checkouts?: Record<string, string>;
  /** Keeps a copy of this Mac's API keys; only `machineKeySync` changes it. */
  syncKeys?: boolean;
  /** Self-hosted endpoints it may use, id → fingerprint; only `machineShareEndpoints` changes it. */
  endpoints?: Record<string, string>;
  /** Opens PRs as klide-bot; only `machineGithubBot` changes it. */
  githubBot?: boolean;
};

export type GithubBotState = "off" | "ready" | "notInstalled" | "keyMissing" | "macKeyMissing" | "unverified" | "unavailable" | "error" | "unknown";

export type MachineFact = { label: string; value: string; tone: MachineFactTone; fix?: string };

export type HostTarget = { os: "linux" | "macos" | "windows"; arch: "x86_64" | "aarch64" };

export type MachineStatus = {
  target?: HostTarget | null;
  id: string;
  label: string;
  sshHost: string;
  /** Ready to start a conversation in the workspace that was checked. */
  ready: boolean;
  /** One line for the picker: what it offers, or why it can't start. */
  caption: string;
  /** Only the project's checkout is missing, which a move can create. */
  projectOnly?: boolean;
  facts: MachineFact[];
  checkout: string | null;
  setup: {
    connection: "connected" | "offline" | "needsTrust" | "needsAuthentication" | "unsupported";
    tailscaleIssue?: "disconnected" | "notVisible" | "peerOffline" | "unverified";
    host: "ready" | "outdated" | "missing" | "unknown";
    /** Runs, but built from older host source than this app (Rust `machines::HelperVerdict::Behind`). */
    hostBehind?: boolean;
    claude: "ready" | "needsLogin" | "missing" | "unknown";
    /** What Kit can run on there: providers whose API key is on the machine,
     *  and the self-hosted endpoints (`custom:*`) it was given. */
    apiKeys?: string[];
    keySync?: "off" | "inSync" | "pending" | "unavailable" | "unknown";
    /** The self-hosted endpoints chosen for this machine, and whether it holds them as this Mac has them now. */
    endpoints?: string[];
    endpointSync?: "off" | "inSync" | "pending" | "unavailable" | "unknown";
    /** Each of `REMOTE_AGENTS` as the probe found it. */
    agents?: {
      id: string;
      version: string | null;
      signedIn: boolean;
      state?: "ready" | "needsLogin" | "missing" | "unknown";
      /** Host-local Codex identity fingerprint and cached catalog, absent on older helpers. */
      accountHint?: string;
      models?: string[];
    }[];
    /** Whether commands there can't read the keys (Rust `secret_wall`). */
    wall?: "ready" | "needsSetup" | "unsupported" | "unknown";
    /** The machine's clock for scheduled Runs (Rust `machine_clock`). */
    clock?: "running" | "needsLinger" | "stopped" | "unsupported" | "unknown";
    scheduleReports?: boolean;
    credentials?: "ready" | "needsLogin" | "unknown";
    github?: "ready" | "needsLogin" | "missing" | "unknown";
    githubScope?: "repository" | "account";
    /** GitHub as klide-bot (Rust `machines::github_bot_state`). */
    githubBot?: GithubBotState;
    /** The repository that was tried, `owner/name`. */
    githubBotRepo?: string;
    project: "ready" | "missing" | "unknown" | "notSelected";
  };
};

/** The default agent on a Remote machine (Rust `REMOTE_PROVIDER`). */
export const REMOTE_PROVIDER = "claude-code";

/** Both the Run host and the client consume this capability registry. */
export type MobileDelegate = keyof typeof mobility;
export const REMOTE_AGENTS = DELEGATE_IDS.filter((id): id is MobileDelegate => Object.prototype.hasOwnProperty.call(mobility, id));

/** What a conversation on a Remote machine may run: one of its CLI agents, or
 *  Kit on a source the machine holds (Rust `remote_machine::validate_request`). */
export function isRemoteProvider(provider: string): boolean {
  return (REMOTE_AGENTS as readonly string[]).includes(provider) || isRemoteApiProvider(provider);
}

/** A model source a machine can hold a credential for (Rust
 *  `machine_inference::remote_source`): a self-hosted endpoint, or a hosted API
 *  with a plain secret and a URL that needs nothing from this Mac. */
export function isRemoteApiProvider(provider: string): boolean {
  if (isCustomProvider(provider)) return /^custom:[a-z0-9-]{1,64}$/.test(provider);
  return providerGroup(provider) === "hosted" && providerEndpointVars(provider).length === 0 && !providerRow(provider)?.keyCommand;
}

export function machinesList(): Promise<Machine[]> {
  return invoke<Machine[]>("machines_list");
}

export type RemoteChanges = { diff: string; status: string; worktree: string };
export function machineRunChanges(runId: string): Promise<RemoteChanges> {
  return invoke("machine_run_changes", { runId });
}

/** The "where it runs" choice that means this Mac. */
export const THIS_MAC = "__this-mac__";

export type BroughtBack = { applied: boolean; branch: string; reason: string | null };

/** Bring a conversation that runs on a machine back to this Mac, files and
 *  history (`remote_machine::agent_bring_back_conversation`). The machine's
 *  work lands in the checkout only when nothing there can be lost; it always
 *  waits on `branch` too. */
export function bringConversationBack(runId: string, workspaceRoot: string): Promise<BroughtBack> {
  return invoke("agent_bring_back_conversation", { runId, workspaceRoot });
}

/** Move a conversation that ran on this Mac to a machine, files and history,
 *  between turns (`remote_machine::agent_move_conversation`). */
export type ReviewedMove = {
  host: string; checkout: string | null; provider: string; session: string | null;
  general?: { cwd: string | null; needsCheckout: boolean };
};

/** Classify the original working directory without creating or trusting a folder. */
export function nativeMoveWorkspace(provider: MobileDelegate, session: string, cwd: string | null) {
  return invoke<{ project: boolean; general: string }>("native_move_workspace", { provider, session, cwd });
}
export function moveConversationToMachine(runId: string, machineId: string, workspaceRoot: string, reviewed?: ReviewedMove): Promise<void> {
  return invoke("agent_move_conversation", { runId, machineId, workspaceRoot, reviewed });
}

/** A move an agent asked for, taken once from its single-use ticket
 *  (`mobility::take_move_request`). */
export type MoveSource = { kind: "native"; provider: MobileDelegate; session: string }
  | { kind: "conversation"; run: string; root: string };
export type MoveRequest = { machine: string; source: MoveSource };
export function takeMoveRequest(ticket: string): Promise<MoveRequest> {
  return invoke("take_move_request", { ticket });
}

/** A step of putting this project on a machine (`machine_project.rs`). */
export type ProjectStage = "folder" | "copy" | "checkout";

/** Put this Mac's project on a machine that doesn't have it yet: an empty
 *  repository there, this Mac's history pushed over SSH, its branch checked
 *  out (`machine_project::machine_prepare_project`). */
export function prepareMachineProject(machineId: string, workspaceRoot: string, onStage: (stage: ProjectStage) => void): Promise<void> {
  const channel = new Channel<ProjectStage>();
  channel.onmessage = onStage;
  return invoke("machine_prepare_project", { machineId, workspaceRoot, onStage: channel });
}

/** One SSH round trip — ask when a picker opens, not on every render. */
export function machineCheck(id: string, workspaceRoot: string | null): Promise<MachineStatus> {
  return invoke<MachineStatus>("machine_check", { id, workspaceRoot });
}

export function machineLabel(machine: Pick<Machine, "id" | "label">): string {
  return machine.label?.trim() || machine.id;
}

const listeners = new Set<() => void>();
export function subscribeMachines(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export async function machineSave(machine: Machine, creating: boolean): Promise<Machine[]> {
  const machines = await invoke<Machine[]>("machine_save", { machine, creating });
  for (const listener of listeners) listener();
  return machines;
}

export async function machineRemove(id: string): Promise<Machine[]> {
  const machines = await invoke<Machine[]>("machine_remove", { id });
  for (const listener of listeners) listener();
  return machines;
}

export const agentInstallActions = {
  "claude-code": "installClaude", codex: "installCodex", opencode: "installOpencode", vibe: "installVibe",
  omp: "installOmp", copilot: "installCopilot", hermes: "installHermes", antigravity: "installAntigravity",
} as const satisfies Record<MobileDelegate, string>;
export type AgentInstallAction = (typeof agentInstallActions)[MobileDelegate];

export type MachineSetupAction = "connect" | "authorize" | "prepare" | "prepareServer" | "prepareServerPrivate" | "closePublicSsh" | "signIn" | "gitHub" | "clone" | "protectKeys"
  | AgentInstallAction | "signInVibe" | "signInCodex" | "signInOpencode";

export type RemoteDirectories = { path: string; parent: string | null; entries: { name: string; path: string }[]; truncated: boolean };
export function machineRemoteDirectories(id: string, path: string): Promise<RemoteDirectories> {
  return invoke("machine_remote_directories", { id, path });
}
export function machineRemoteCreateDirectory(id: string, parent: string, name: string): Promise<RemoteDirectories> {
  return invoke("machine_remote_create_directory", { id, parent, name });
}

export type RepositoryContext = { repository: string; authorName: string; authorEmail: string };
export function machineRepositoryContext(workspaceRoot: string): Promise<RepositoryContext> { return invoke("machine_repository_context", { workspaceRoot }); }
export function machineRepositoryConnect(id: string, workspaceRoot: string, allowPush: boolean | null): Promise<string> { return invoke("machine_repository_connect", { id, workspaceRoot, allowPush }); }
export function machineRepositoryConfigure(id: string, workspaceRoot: string, path: string): Promise<void> { return invoke("machine_repository_configure", { id, workspaceRoot, path }); }
export function machineGithubAccounts(id: string): Promise<string[]> { return invoke("machine_github_accounts", { id }); }
export function machineGithubLogout(id: string, login: string): Promise<void> { return invoke("machine_github_logout", { id, login }); }

/** Explicit setup action; downloads this revision's public helper. With
 *  `chooseBinary`, Rust opens the native file dialog itself (the webview never
 *  names a path) and resolves `false` when the person cancels it. */
export async function machineInstallHost(id: string, { chooseBinary = false, expectedHost }: { chooseBinary?: boolean; expectedHost?: string } = {}): Promise<boolean> {
  const installed = await invoke<boolean>("machine_install_host", { id, chooseBinary, expectedHost });
  if (installed) for (const listener of listeners) listener();
  return installed;
}

/** This Mac runs a signed-in Tailscale, so a prepared server can join its network. */
export function machineTailscaleReady(): Promise<boolean> {
  return invoke("machine_tailscale_ready");
}

export type MachineConnectionMethod = "tailscale" | "vpn" | "ssh";
export type MachineCandidate = { label: string; sshHost: string; source: "tailscale" | "sshConfig" | "saved"; online: boolean | null; supported: boolean; detail: string; machine: Machine | null };
export type MachineDiscovery = { machines: MachineCandidate[]; message: string };
export function machineDiscover(method: MachineConnectionMethod): Promise<MachineDiscovery> {
  return invoke("machine_discover", { method });
}
