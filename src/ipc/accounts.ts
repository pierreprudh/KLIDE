import { invoke } from "@tauri-apps/api/core";

// Account snapshots (mirrors `accounts::Account*` serde camelCase output).
export type AccountIdentity = {
  authMode?: string;
  accountId?: string;
  keyFingerprint?: string;
  email?: string;
  detail?: string;
};
export type AccountRow = {
  name: string;
  savedMs: number;
  identity: AccountIdentity;
  active: boolean;
};
export type AccountsView = {
  provider: string;
  accounts: AccountRow[];
  currentUnsaved?: AccountIdentity;
  present: boolean;
  snapshotsSupported?: boolean;
};

export function listAccounts(provider: string): Promise<AccountsView> {
  return invoke<AccountsView>("accounts_list", { provider });
}

export function activateAccount(provider: string, name: string): Promise<void> {
  return invoke<void>("account_activate", { provider, name });
}

export async function saveCurrentAccount(provider: string, name: string): Promise<void> {
  await invoke("account_save_current", { provider, name });
}
