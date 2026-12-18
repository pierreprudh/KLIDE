import { invoke } from "@tauri-apps/api/core";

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
 * 4000 files and 8 levels deep, skipping well-known non-source directories.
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

export function writeWorkspaceTextFile(
  workspaceRoot: string,
  path: string,
  content: string,
): Promise<void> {
  return invoke<void>("write_text_file", {
    workspaceRoot,
    path: workspacePath(workspaceRoot, path),
    content,
  });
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
