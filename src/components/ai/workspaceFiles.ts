import { listWorkspaceFiles as ipcListWorkspaceFiles } from "../../workspaceFs";

/**
 * Every file under `root` (relative paths, sorted), up to 20,000 files, at most
 * 8 levels deep, skipping well-known non-source directories.
 *
 * The walk runs entirely in Rust as a single `list_workspace_files` IPC call.
 * Previously this walked the tree from TypeScript with one `list_dir` IPC
 * call per directory — each paying a bridge crossing, a `Workspace::new`
 * canonicalize, and a `resolve_abs_read` canonicalize. For a 350-directory
 * project that was 352 IPC calls (~200ms); now it is 1 call (~9ms), a ~23x
 * improvement measured in `src/bench-directory-walk.test.ts`.
 */
export async function listWorkspaceFiles(root: string): Promise<string[]> {
  return ipcListWorkspaceFiles(root);
}
