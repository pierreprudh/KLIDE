// How Monaco writes a file's path: from the open folder (`src/App.tsx`), not
// from the disk's root. `monaco-setup.ts` hands this to Monaco at start.

import type { Uri } from "monaco-editor";

let root: string | null = null;

export function setLabelRoot(folder: string | null): void {
  root = folder?.replace(/\/+$/, "") || null;
}

export const labelService = {
  getUriLabel(uri: Pick<Uri, "scheme" | "path" | "fsPath">): string {
    const path = uri.scheme === "file" ? uri.fsPath : uri.path;
    if (!root) return path;
    if (path === root) return "";
    return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
  },
  getUriBasenameLabel: (uri: Pick<Uri, "path">): string => uri.path.split("/").pop() ?? "",
};
