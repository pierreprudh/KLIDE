import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { type OnMount } from "@monaco-editor/react";
import { createOpenFiles } from "../openFiles";

export type AutoSaveMode = "off" | "delay" | "blur";

/** How every surface opens a file: by name, from the open project unless
 *  `root` says otherwise. Rejects when it cannot be read. */
export type OpenFileInTab = (
  path: string,
  position?: { line: number; column: number },
  root?: string,
) => Promise<void>;

/**
 * The editor's tabs, on screen. What happens to an open file is decided in
 * `openFiles.ts`; this adds what needs a window: when to auto-save, when to
 * look at the disk, and landing on a line once the tab shows.
 */
export function useEditorTabs(opts: {
  notify: (msg: string) => void;
  workspaceRoot: string | null;
  /** Auto-save dirty tabs: after a 1s typing pause, or when the window loses focus. */
  autoSave?: AutoSaveMode;
  /** Ask before closing a tab with unsaved changes. Defaults to true. */
  confirmCloseDirty?: boolean;
}) {
  const { workspaceRoot, autoSave = "off", confirmCloseDirty = true } = opts;
  const notifyRef = useRef(opts.notify);
  notifyRef.current = opts.notify;
  const [store] = useState(() => createOpenFiles({ notify: (message) => notifyRef.current(message) }));
  const { files: tabs, activeIdx } = useSyncExternalStore(store.subscribe, store.get);
  const active = activeIdx >= 0 ? tabs[activeIdx] : null;

  // Monaco instance + the position a search-result click wants to land on.
  // The reveal runs in an effect so it fires after the tab's content commits.
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);
  const [pendingReveal, setPendingReveal] = useState<
    { path: string; line: number; column: number } | null
  >(null);
  useEffect(() => {
    if (!pendingReveal || active?.path !== pendingReveal.path) return;
    const editor = editorRef.current;
    if (!editor) return;
    editor.revealLineInCenter(pendingReveal.line);
    editor.setPosition({ lineNumber: pendingReveal.line, column: pendingReveal.column });
    editor.focus();
    setPendingReveal(null);
  }, [pendingReveal, activeIdx]);

  const openFile: OpenFileInTab = async (path, position, root = workspaceRoot ?? undefined) => {
    if (!root) throw new Error("no project open");
    const opened = await store.open(root, path);
    if (position) setPendingReveal({ path: opened, ...position });
  };

  // Auto-save "delay": debounce 1s after the last keystroke in the active tab.
  useEffect(() => {
    if (autoSave !== "delay" || !active?.dirty) return;
    const path = active.path;
    const timer = window.setTimeout(() => void store.save(path, { ask: false }), 1_000);
    return () => window.clearTimeout(timer);
  }, [autoSave, active?.path, active?.code, active?.dirty, store]);

  // Auto-save "delay": switching tabs is a natural save point — flush the tab
  // you just left (its pending debounce timer was cleared by the cleanup above).
  useEffect(() => {
    if (autoSave !== "delay") return;
    for (const { path } of store.get().files) if (path !== active?.path) void store.save(path, { ask: false });
  }, [autoSave, active?.path, store]);

  // Auto-save "blur": flush every dirty tab when the window loses focus.
  useEffect(() => {
    if (autoSave !== "blur") return;
    const flush = () => {
      for (const { path } of store.get().files) void store.save(path, { ask: false });
    };
    window.addEventListener("blur", flush);
    return () => window.removeEventListener("blur", flush);
  }, [autoSave, store]);

  // Look at the open files on disk every two seconds. Skipped while hidden.
  // macOS WebKit can call a visible window hidden (main.tsx), so showing or
  // focusing the window looks at once — an agent's edit is never left
  // unreloaded behind a skipped tick.
  const anyOpen = tabs.length > 0;
  useEffect(() => {
    if (!anyOpen) return;
    const look = () => void store.check();
    const lookIfVisible = () => { if (!document.hidden) look(); };
    const interval = window.setInterval(lookIfVisible, 2_000);
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", lookIfVisible);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", lookIfVisible);
    };
  }, [anyOpen, store]);

  return {
    tabs,
    activeIdx,
    active,
    editorRef,
    openFile,
    setActiveIdx: (to: number | ((index: number) => number)) =>
      store.select(typeof to === "function" ? to(store.get().activeIdx) : to),
    updateActiveCode: (code: string) => { if (active) store.edit(active.path, code); },
    onEntryRenamed: store.renamed,
    onEntryDeleted: store.deleted,
    closeTab: async (index: number) => {
      if (tabs[index]) await store.close(tabs[index].path, { ask: confirmCloseDirty });
    },
    saveActive: async () => { if (active) await store.save(active.path, { ask: true }); },
    onAgentWrote: store.wroteTo,
  };
}
