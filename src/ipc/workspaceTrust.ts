// Typed frontend Adapter for the `workspace_trust_*` pair — which folders a
// person has trusted. Rust owns the list (`~/.klide/trusted-folders.json`)
// because Rust's git launcher is what acts on it.

import { invoke } from "@tauri-apps/api/core";

export type WorkspaceTrust = {
  trusted: boolean;
  /** Restricted, and the repository's own Git settings name programs, so
   *  Klide runs no Git there until the folder is trusted. */
  gitPaused: boolean;
};

export function workspaceTrustStatus(root: string): Promise<WorkspaceTrust> {
  return invoke<WorkspaceTrust>("workspace_trust_status", { root });
}

/** Trust folders a person asked to trust; Rust confirms natively first and
 *  rejects with `TRUST_DECLINED` when they cancel. */
export function trustWorkspaces(roots: string[]): Promise<void> {
  return invoke("workspace_trust_grant", { roots });
}

/** What `workspace_trust_grant` rejects with when the person cancels. */
export const TRUST_DECLINED = "Trust was not approved";

/** Klide's one-time upgrade: the folders already in recents are trusted
 *  without a prompt. Rust only acts while no trusted list exists yet. */
export function migrateWorkspaceTrust(roots: string[]): Promise<void> {
  return invoke("workspace_trust_migrate", { roots });
}

/** The trusted folders, in the order they were trusted. */
export function trustedFolders(): Promise<string[]> {
  return invoke<string[]>("workspace_trust_list");
}

/** Stop trusting one folder on the list. */
export function untrustWorkspace(root: string): Promise<void> {
  return invoke("workspace_trust_revoke", { root });
}
