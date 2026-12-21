import { listWorkspaceDir } from "./workspaceFs";
import { isDelegateId } from "./delegates";
import { githubAccounts, githubCurrentUser, githubSetAccount } from "./ipc/git";
import { setGitHubUserInfo } from "./hooks/useUserInfo";
import { activateAccount, listAccounts } from "./ipc/accounts";
import { saveSpace, withProject, type Space } from "./spaces";

/** Listing a project's own root failed because the folder isn't there (moved,
 *  deleted, on a drive that isn't mounted), not because it can't be read. */
export function folderIsGone(error: unknown): boolean {
  return /\(os error [23]\)/.test(String(error));
}

/** The project a space opens on: the last one, else the next it remembers that
 *  still exists. `gone` is the one it would have opened first. The space keeps
 *  every folder: a missing one may only be on an unplugged drive. */
export async function findSpaceProject(space: Space): Promise<{ root?: string; gone?: string }> {
  let gone: string | undefined;
  for (const root of new Set([space.lastRoot, ...space.folders])) {
    if (!root) continue;
    try {
      await listWorkspaceDir(root, ".");
    } catch (error) {
      if (folderIsGone(error)) { gone ??= root; continue; }
      // Any other failure is worth showing: activateSpace reports it.
    }
    return { root, gone };
  }
  return { gone };
}

// Resolve the project and snapshot before touching either login. Never let a
// missing snapshot fall through to whichever CLI account happens to be live.
export async function activateSpace(space: Space, root: string, existing?: Space[]) {
  await listWorkspaceDir(root, ".");
  const provider = space.provider;
  const snapshot = space.account;
  let switchCli = false;
  if (provider && isDelegateId(provider) && snapshot) {
    const view = await listAccounts(provider);
    const selected = view.accounts.find(a => a.name === snapshot);
    if (!selected) throw new Error("The saved login is missing. Edit this space and choose a login.");
    switchCli = !selected.active;
    if (switchCli && view.currentUnsaved) {
      throw new Error("Save the current CLI login in Settings → Accounts before switching.");
    }
  }

  const gh = await githubAccounts();
  const pin = space.github || null;
  let changed = false;
  try {
    if (pin || gh.pinned) {
      // Clearing the last pin can succeed with no active GitHub user.
      const user = await githubSetAccount(pin).catch(async error => {
        if (pin || (await githubAccounts()).pinned) throw error;
        return { login: "", avatarUrl: "" };
      });
      changed = pin !== gh.pinned;
      if (pin && user.login !== pin) throw new Error("Check your GitHub login before opening this space.");
      setGitHubUserInfo(user);
    }
    if (switchCli && provider && snapshot) {
      await activateAccount(provider, snapshot);
      window.dispatchEvent(new Event("klide-accounts-changed"));
    }
    const next = withProject(space, root);
    saveSpace(next, existing);
    return next;
  } catch (error) {
    if (changed) {
      try {
        setGitHubUserInfo(await githubSetAccount(gh.pinned));
      } catch {
        throw new Error(`${String(error)} Check your GitHub login in Settings before continuing.`);
      }
    }
    throw error;
  }
}

export async function spaceLoginsMatch(space: Space) {
  const { provider, account, github } = space;
  const gh = await githubAccounts();
  if (github) {
    if (gh.pinned !== github || (await githubCurrentUser()).login !== github) return false;
  } else if (gh.pinned) return false;
  if (provider && account && isDelegateId(provider)) {
    const view = await listAccounts(provider);
    return view.accounts.some(a => a.name === account && a.active);
  }
  return true;
}
