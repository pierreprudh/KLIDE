// The files open in the editor, and the one place that decides what happens to
// them: opened, typed in, saved, renamed, closed, or changed on disk by
// somebody else.
//
// Two rules hold everywhere:
//  - A file is its absolute path and the project it was opened from. However it
//    was reached (Explorer, ⌘P, search, a link, an agent), it has one tab, and
//    it is saved back into its own project even when another one is open now.
//  - What you typed is never replaced by what is on disk. A tab without edits
//    follows the disk; one with edits is marked, and you decide when you save.
//
// Free of React and Monaco: `useEditorTabs` draws it, `openFiles.test.ts`
// drives it.

import { confirmAction } from "./confirmAction";
import { errMessage } from "./errors";
import {
  type FileMetric,
  fileMetrics,
  isImagePath,
  isWriteConflict,
  readWorkspaceFileDataUri,
  readWorkspaceTextFile,
  readWorkspaceTextFilesBatch,
  workspacePath,
  writeWorkspaceTextFile,
} from "./workspaceFs";

export type OpenFile = {
  /** Absolute, so one file never has two spellings. */
  path: string;
  /** The project it was opened from: where it is read, watched and saved. */
  root: string;
  code: string;
  dirty: boolean;
  /** Somebody else changed the file while there were edits here. */
  externalChanged?: boolean;
  /** The file is no longer on disk. */
  missing?: boolean;
  /** The text last read from or written to disk: the baseline that tells
   *  somebody else's edit from our own save. */
  diskCode?: string;
  /** The file's metadata at that moment, so an unchanged file is never re-read. */
  diskMtimeMs?: number;
  diskSize?: number;
  /** Image files: a `data:<mime>;base64,…` URI, shown as a picture. Read-only. */
  dataUri?: string;
};

export type OpenFilesState = { files: OpenFile[]; activeIdx: number };

/** What it needs from outside. Tests pass a disk made of a Map. */
export type OpenFilesDeps = {
  readText: (root: string, path: string) => Promise<string>;
  readTexts: (root: string, paths: string[]) => Promise<Record<string, string>>;
  readImage: (root: string, path: string) => Promise<string>;
  metrics: (root: string, paths: string[]) => Promise<Record<string, FileMetric>>;
  /** Guarded: rejects with a conflict when the disk is not `lastSeen`. */
  write: (root: string, path: string, text: string, lastSeen: string | null | undefined) => Promise<void>;
  confirm: typeof confirmAction;
  notify: (message: string) => void;
};

const onDisk = {
  readText: readWorkspaceTextFile,
  readTexts: readWorkspaceTextFilesBatch,
  readImage: readWorkspaceFileDataUri,
  metrics: fileMetrics,
  write: writeWorkspaceTextFile,
  confirm: confirmAction,
};

/** Saving would not simply continue from what is on disk: say so, and ask. */
export const changedOnDisk = (file: Pick<OpenFile, "externalChanged" | "missing">) =>
  Boolean(file.externalChanged || file.missing);

const nameOf = (path: string) => path.split("/").pop() ?? path;

/** The one spelling of a file: absolute, without `.`, `..` or doubled slashes. */
export function filePath(root: string, path: string): string {
  const absolute = workspacePath(root, path).replace(/\\/g, "/");
  const parts: string[] = [];
  for (const part of absolute.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return `${absolute.startsWith("/") ? "/" : ""}${parts.join("/")}`;
}

export type OpenFiles = ReturnType<typeof createOpenFiles>;

export function createOpenFiles(given: Pick<OpenFilesDeps, "notify"> & Partial<OpenFilesDeps>) {
  const deps: OpenFilesDeps = { ...onDisk, ...given };
  let state: OpenFilesState = { files: [], activeIdx: -1 };
  const listeners = new Set<() => void>();
  /** Bumped by each save: an older look at the disk no longer counts. */
  const writes = new Map<string, number>();
  const saving = new Map<string, Promise<boolean>>();
  let looking: Promise<void> = Promise.resolve();
  let lookQueued = false;

  function set(files: OpenFile[], activeIdx: number) {
    state = { files, activeIdx: files.length === 0 ? -1 : Math.min(Math.max(activeIdx, 0), files.length - 1) };
    listeners.forEach((listener) => listener());
  }
  const find = (path: string) => state.files.find((file) => file.path === path);
  function update(path: string, change: (file: OpenFile) => OpenFile) {
    if (find(path)) set(state.files.map((file) => (file.path === path ? change(file) : file)), state.activeIdx);
  }
  /** Drop files, keeping the active one active when it stays. */
  function drop(gone: (path: string) => boolean) {
    const files = state.files.filter((file) => !gone(file.path));
    if (files.length === state.files.length) return;
    const active = state.files[state.activeIdx]?.path;
    const kept = files.findIndex((file) => file.path === active);
    set(files, kept >= 0 ? kept : Math.min(state.activeIdx, files.length - 1));
  }

  /** Open a file in a tab, or go to the tab it already has. Rejects when it
   *  cannot be read; nothing opens then. Answers the path the tab goes by. */
  async function open(root: string, path: string): Promise<string> {
    const full = filePath(root, path);
    if (!find(full)) {
      const file: OpenFile = isImagePath(full)
        ? { path: full, root, code: "", dirty: false, dataUri: await deps.readImage(root, full) }
        : await deps.readText(root, full).then((text) => ({ path: full, root, code: text, dirty: false, diskCode: text }));
      // Asked for twice before the first read came back: still one tab.
      if (!find(full)) set([...state.files, file], state.files.length);
    }
    select(state.files.findIndex((file) => file.path === full));
    return full;
  }

  function select(index: number) {
    if (index !== state.activeIdx && state.files[index]) set(state.files, index);
  }

  function edit(path: string, code: string) {
    update(path, (file) => ({ ...file, code, dirty: true }));
  }

  /** Folder-aware: renaming a folder moves every open file under it. Both
   *  paths are absolute, as the Explorer keeps every entry, like `file.path`. */
  function renamed(from: string, to: string) {
    set(
      state.files.map((file) =>
        file.path === from || file.path.startsWith(`${from}/`) ? { ...file, path: to + file.path.slice(from.length) } : file,
      ),
      state.activeIdx,
    );
  }

  /** A file or a folder, by its absolute path. */
  function deleted(path: string) {
    drop((open) => open === path || open.startsWith(`${path}/`));
  }

  async function close(path: string, { ask }: { ask: boolean }) {
    if (ask && find(path)?.dirty) {
      const yes = await deps.confirm("Your changes are not saved.", { title: `Close ${nameOf(path)}?`, action: "Close" });
      if (!yes) return;
    }
    drop((open) => open === path);
  }

  /** Write a file back. Without `ask` (auto-save) a file that also changed on
   *  disk is left alone: overwriting it is a decision, so it waits for ⌘S. */
  async function save(path: string, { ask }: { ask: boolean }): Promise<void> {
    const file = find(path);
    if (!file || file.dataUri !== undefined) return;
    if (!ask && (!file.dirty || changedOnDisk(file))) return;
    if (changedOnDisk(file)) {
      const yes = file.missing
        ? await deps.confirm("Saving creates it again.", { title: `${nameOf(path)} is no longer on disk`, action: "Save" })
        : await deps.confirm("Saving replaces the version on disk with yours.", {
            title: `${nameOf(path)} changed on disk while you were editing`,
            action: "Save anyway",
          });
      if (!yes) return;
    }
    // One write at a time per file, each with the text of that moment.
    const turn = (saving.get(path) ?? Promise.resolve(true)).then(() => write(path, ask));
    saving.set(path, turn);
    const landed = await turn;
    if (saving.get(path) === turn) saving.delete(path);
    if (landed) return;
    // The file moved on before the watcher saw it. Take a look, which reloads
    // an unedited tab and flags an edited one, then put the question.
    await inTurn(() => lookAt([path], { quiet: true, reread: true }));
    const now = find(path);
    if (!now?.dirty) return;
    if (!changedOnDisk(now)) deps.notify(`${nameOf(path)} was not saved: it changed on disk`);
    else if (ask) await save(path, { ask });
  }

  /** False when the disk was not what this tab last saw: nothing was written. */
  async function write(path: string, ask: boolean): Promise<boolean> {
    const file = find(path);
    if (!file || (!ask && !file.dirty)) return true;
    const { root, code } = file;
    const bump = () => writes.set(path, (writes.get(path) ?? 0) + 1);
    bump();
    try {
      await deps.write(root, path, code, file.missing ? null : file.diskCode);
      // Typed during the write: that text is newer than the disk, so the file
      // stays unsaved, on top of what was just written.
      update(path, (now) => ({
        ...now, diskCode: code, dirty: now.code !== code,
        externalChanged: false, missing: false, diskMtimeMs: undefined, diskSize: undefined,
      }));
    } catch (e) {
      if (isWriteConflict(e)) return false;
      console.error("Save failed:", e);
      deps.notify(`${ask ? "Save" : "Auto-save"} failed: ${errMessage(e)}`);
    } finally {
      bump();
    }
    return true;
  }

  /** The disk as just read, against what the tab holds. */
  function settle(path: string, text: string, metric: FileMetric, quiet: boolean) {
    const file = find(path);
    if (!file) return;
    const seen = { diskCode: text, diskMtimeMs: metric.mtimeMs, diskSize: metric.size, missing: false };
    if (text === file.diskCode) {
      // Our own save, a rename, or a file that came back as it was. A change
      // already flagged stays flagged: nothing has settled it.
      update(path, (now) => ({ ...now, ...seen }));
    } else if (file.dirty && text !== file.code) {
      update(path, (now) => ({ ...now, ...seen, externalChanged: true }));
      deps.notify(`${nameOf(path)} changed on disk`);
    } else {
      update(path, (now) => ({ ...now, ...seen, code: text, dirty: false, externalChanged: false }));
      if (!quiet) deps.notify(`Reloaded ${nameOf(path)}`);
    }
  }

  async function lookAt(paths: string[], { quiet, reread }: { quiet: boolean; reread: boolean }) {
    const watched = state.files.filter((file) => file.dataUri === undefined && paths.includes(file.path));
    for (const root of new Set(watched.map((file) => file.root))) {
      const mine = watched.filter((file) => file.root === root);
      const before = new Map(mine.map((file) => [file.path, writes.get(file.path) ?? 0]));
      const current = (path: string) => before.get(path) === (writes.get(path) ?? 0);
      try {
        // One call for every open file; only those whose metadata moved are read.
        const metrics = await deps.metrics(root, mine.map((file) => file.path));
        const read: string[] = [];
        for (const { path } of mine) {
          const file = find(path);
          if (!file || !current(path)) continue;
          const metric = metrics[path];
          if (!metric?.exists) {
            if (!file.missing) {
              update(path, (now) => ({ ...now, missing: true }));
              deps.notify(`${nameOf(path)} is unavailable on disk`);
            }
          } else if (reread || file.missing || file.diskMtimeMs !== metric.mtimeMs || file.diskSize !== metric.size) {
            read.push(path);
          }
        }
        if (read.length === 0) continue;
        const texts = await deps.readTexts(root, read);
        for (const path of read) {
          if (texts[path] !== undefined && current(path)) settle(path, texts[path], metrics[path], quiet);
        }
      } catch {
        // The project itself cannot be reached: say nothing, look again later.
      }
    }
  }

  /** Looks never overlap, so an older one cannot land after a newer one. */
  function inTurn(look: () => Promise<void>): Promise<void> {
    looking = looking.then(look);
    return looking;
  }

  /** Look at every open file on disk. Cheap when nothing moved. */
  function check(): Promise<void> {
    if (lookQueued) return looking;
    lookQueued = true;
    return inTurn(() => {
      lookQueued = false;
      return lookAt(state.files.map((file) => file.path), { quiet: false, reread: false });
    });
  }

  /** An agent working in `root` wrote this file. The same name in another
   *  checkout is another file, so a worktree's edit never lands in a tab of the
   *  main one. */
  function wroteTo(root: string, path: string): Promise<void> {
    const full = filePath(root, path);
    if (!find(full)) return Promise.resolve();
    return inTurn(() => lookAt([full], { quiet: true, reread: true }));
  }

  return {
    get: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    open, select, edit, renamed, deleted, close, save, check, wroteTo,
  };
}
