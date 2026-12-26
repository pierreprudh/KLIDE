import { invoke } from "@tauri-apps/api/core";
import { errMessage } from "./errors";

export type WorkspaceEntry = {
  name: string;
  isDirectory: boolean;
};

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

export function workspacePath(workspaceRoot: string, path: string): string {
  if (isAbsolutePath(path)) return path;
  const sep = workspaceRoot.includes("\\") && !workspaceRoot.includes("/") ? "\\" : "/";
  return `${workspaceRoot.replace(/[\\/]+$/, "")}${sep}${path.replace(/^[\\/]+/, "")}`;
}

export function listWorkspaceDir(workspaceRoot: string, path: string): Promise<WorkspaceEntry[]> {
  return invoke<WorkspaceEntry[]>("list_dir", {
    workspaceRoot,
    path: workspacePath(workspaceRoot, path),
  });
}

/**
 * Read several directories in one IPC call. Returns a map of the requested
 * path → its entries; a path that fails to read maps to an empty list.
 * Used by the Sidebar's periodic refresh to avoid one IPC call per expanded
 * folder every three seconds.
 */
export function listWorkspaceDirBatch(
  workspaceRoot: string,
  paths: string[],
): Promise<Record<string, WorkspaceEntry[]>> {
  return invoke<Record<string, WorkspaceEntry[]>>("list_dir_batch", {
    workspaceRoot,
    paths: paths.map((p) => workspacePath(workspaceRoot, p)),
  });
}

/**
 * List every file under the workspace root (relative paths, sorted), up to
 * 20,000 files and 8 levels deep, skipping well-known non-source directories.
 * The walk runs entirely in Rust — one IPC call instead of one per directory.
 */
export function listWorkspaceFiles(workspaceRoot: string): Promise<string[]> {
  return invoke<string[]>("list_workspace_files", { workspaceRoot });
}

export function readWorkspaceTextFile(workspaceRoot: string, path: string): Promise<string> {
  return invoke<string>("read_text_file", {
    workspaceRoot,
    path: workspacePath(workspaceRoot, path),
  });
}

export type FileMetric = {
  exists: boolean;
  mtimeMs: number;
  size: number;
};

/**
 * Lightweight metadata (mtime + size) for several files in one IPC call.
 * Used by the editor's external-change watcher to skip unchanged files
 * without reading their full content across the bridge every poll tick.
 */
export function fileMetrics(
  workspaceRoot: string,
  paths: string[],
): Promise<Record<string, FileMetric>> {
  return invoke<Record<string, FileMetric>>("file_metrics", {
    workspaceRoot,
    paths: paths.map((p) => workspacePath(workspaceRoot, p)),
  });
}

/**
 * Read several text files in one IPC call. Returns a map of path → content;
 * files that fail to read are omitted. Used for files whose metadata changed.
 */
export function readWorkspaceTextFilesBatch(
  workspaceRoot: string,
  paths: string[],
): Promise<Record<string, string>> {
  return invoke<Record<string, string>>("read_text_files_batch", {
    workspaceRoot,
    paths: paths.map((p) => workspacePath(workspaceRoot, p)),
  });
}

/**
 * Save text. Pass `lastSeen` whenever the file was read first: the exact text
 * it held, or `null` if there was no file. The write then lands only while
 * that is still true; otherwise nothing is written and the promise rejects
 * with a conflict (`isWriteConflict`). Without it, whatever is there is
 * replaced.
 */
export function writeWorkspaceTextFile(
  workspaceRoot: string,
  path: string,
  content: string,
  lastSeen?: string | null,
): Promise<void> {
  return invoke<void>("write_text_file", {
    workspaceRoot,
    path: workspacePath(workspaceRoot, path),
    content,
    ...(lastSeen === undefined ? {} : { lastSeen: { text: lastSeen } }),
  });
}

/** `WRITE_CONFLICT` in src-tauri/src/workspace.rs: how every conflict ends. */
const WRITE_CONFLICT = "so nothing was written.";

/** Whether a guarded write was refused because the file is no longer what the
 *  writer last saw. The message is a sentence a person can read as it is. */
export function isWriteConflict(err: unknown): boolean {
  return errMessage(err).endsWith(WRITE_CONFLICT);
}

/** What a file holds now, or null when there is none: the `lastSeen` for a save
 *  the person makes knowing the file moved on. */
export async function readLastSeen(workspaceRoot: string, path: string): Promise<string | null> {
  return (await workspacePathExists(workspaceRoot, path)) ? readWorkspaceTextFile(workspaceRoot, path) : null;
}

/** Read a file as a self-contained `data:<mime>;base64,…` URI — for binary
 *  files (images) the text reader would corrupt. */
export function readWorkspaceFileDataUri(workspaceRoot: string, path: string): Promise<string> {
  return invoke<string>("read_file_data_uri", {
    workspaceRoot,
    path: workspacePath(workspaceRoot, path),
  });
}

const IMAGE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "apng",
]);

/** Whether a path looks like an image we render as a picture rather than text. */
export function isImagePath(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.has(ext);
}

export function workspacePathExists(workspaceRoot: string, path: string): Promise<boolean> {
  return invoke<boolean>("path_exists", {
    workspaceRoot,
    path: workspacePath(workspaceRoot, path),
  });
}

export function deleteWorkspaceEntry(workspaceRoot: string, path: string): Promise<void> {
  return invoke<void>("delete_entry", {
    workspaceRoot,
    path: workspacePath(workspaceRoot, path),
  });
}
