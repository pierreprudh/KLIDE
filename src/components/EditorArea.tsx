// Points the loader at the bundled editor before <Editor> mounts (see file).
import "../monaco-setup";
// The one instance `monaco-setup` configures, as in `src/lsp/editor.ts`.
import * as monaco from "monaco-editor";
import { useEffect, useRef } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import {
  getMonacoThemeId,
  prepareMonaco,
  type ThemeId,
} from "../theme";
import { keysFor } from "../shortcuts";
import { Kbd } from "./Kbd";
import { modelUri, retryUnavailable, setOpenTabs, type OpenTab } from "../lsp/editor";
import { useWorkspaceTrust } from "../workspaceTrust";
import { SETTINGS, useSetting } from "../settingsStore";
import { workspaceRelative } from "../revealPath";
import type { OpenFileInTab } from "../hooks/useEditorTabs";
import { addSelectionToChat, clearEditorContext, setEditorContext, type EditorContext } from "../editorContext";

/** Actions the no-file launcher can fire; App maps them onto the same
 *  handlers its global shortcuts use, so click and chord stay one code path. */
export type EditorEmptyAction =
  | "go-to-file"
  | "command-palette"
  | "find-in-files"
  | "toggle-terminal";

type Props = {
  code: string;
  /** The file on screen, every open tab, and the open folder: what the
   *  language servers need to know (`src/lsp/editor.ts`). */
  path: string | null;
  tabs: readonly OpenTab[];
  workspaceRoot: string | null;
  /** Opens a file in a tab, for a definition that lives elsewhere. */
  onOpenFile: OpenFileInTab;
  onChange: (v: string) => void;
  language?: string;
  hasFile: boolean;
  theme: ThemeId;
  fontSize: number;
  lineNumbers: boolean;
  wordWrap: boolean;
  minimap: boolean;
  /** App keeps a ref to the Monaco editor for goto-line / reveal commands. */
  onEditorMount?: (editor: Parameters<OnMount>[0]) => void;
  /** Fired by the no-file launcher rows. */
  onEmptyAction?: (action: EditorEmptyAction) => void;
};

/** Languages written as prose, where completing words while typing only gets
 *  in the way. */
const PROSE_LANGUAGES = new Set(["markdown", "plaintext"]);

export function EditorArea({
  code,
  path,
  tabs,
  workspaceRoot,
  onOpenFile,
  onChange,
  language = "plaintext",
  hasFile,
  theme,
  fontSize,
  lineNumbers,
  wordWrap,
  minimap,
  onEditorMount,
  onEmptyAction,
}: Props) {
  const editorTheme = getMonacoThemeId(theme);
  const [codeIntelligence] = useSetting(SETTINGS.codeIntelligence);
  const { restricted } = useWorkspaceTrust(workspaceRoot);
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);
  const settling = useRef(false);
  const uri = path === null ? undefined : modelUri(workspaceRoot, path);

  // Only what the servers act on: which tabs, and which have unsaved edits.
  const tabKey = tabs.map((tab) => `${tab.dirty ? "*" : " "}${tab.path}`).join("\n");
  const [shared] = useSetting(SETTINGS.shareEditorContext);
  const dirty = tabs.some((tab) => tab.path === path && tab.dirty);
  const latest = useRef({ tabs, onOpenFile, code, path, workspaceRoot, dirty, shared });
  latest.current = { tabs, onOpenFile, code, path, workspaceRoot, dirty, shared };

  // What the chat knows of this editor (`src/editorContext.ts`).
  const published = useRef<EditorContext | null>(null);
  function publish() {
    const { path, workspaceRoot: root, dirty, shared } = latest.current;
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (path === null || !editor || !model) {
      clearEditorContext(published.current);
      published.current = null;
      return;
    }
    const range = editor.getSelection();
    // A drag that ends at the start of a line did not take that line.
    const endLine = !range ? 0
      : range.endColumn === 1 && range.endLineNumber > range.startLineNumber ? range.endLineNumber - 1 : range.endLineNumber;
    // Several lines go whole, however the drag began and ended; within one
    // line the exact words are the point.
    const text = !range || range.isEmpty() ? ""
      : range.startLineNumber === range.endLineNumber ? model.getValueInRange(range)
      : model.getValueInRange(new monaco.Range(range.startLineNumber, 1, endLine, model.getLineMaxColumn(endLine)));
    published.current = {
      root, path: workspaceRelative(path, root) ?? path, dirty, shared,
      selection: range && text.trim()
        ? { startLine: range.startLineNumber, endLine, text }
        : null,
      place: () => {
        const box = editor.getDomNode()?.getBoundingClientRect();
        const layout = editor.getLayoutInfo();
        if (!range || !box?.width) return null;
        const line = editor.getOption(monaco.editor.EditorOption.lineHeight);
        const top = Math.max(0, editor.getTopForLineNumber(range.startLineNumber) - editor.getScrollTop());
        const bottom = Math.min(box.height, editor.getTopForLineNumber(endLine) - editor.getScrollTop() + line);
        if (bottom <= top) return null;
        const words = range.startLineNumber === range.endLineNumber
          ? editor.getScrolledVisiblePosition(range.getStartPosition())?.left : undefined;
        const left = words ?? layout.contentLeft;
        const size = editor.getOption(monaco.editor.EditorOption.fontSize);
        const widest = Math.max(...text.split("\n").map((l) => l.length)) * size * 0.62 + 16;
        return {
          left: box.left + left, top: box.top + top, height: bottom - top, fontSize: size,
          width: Math.max(60, Math.min(widest, layout.contentLeft + layout.contentWidth - left)),
        };
      },
      read: () => ({
        text: model.isDisposed() ? "" : model.getValue(),
        errors: monaco.editor.getModelMarkers({ resource: model.uri })
          .filter((marker) => marker.severity === monaco.MarkerSeverity.Error)
          .map((marker) => ({ line: marker.startLineNumber, message: marker.message })),
      }),
    };
    setEditorContext(published.current);
  }
  useEffect(publish, [path, workspaceRoot, dirty, shared]);
  useEffect(() => () => clearEditorContext(published.current), []);
  useEffect(() => {
    // Each tab keeps its own model now, and one left in the background may
    // have been reloaded from disk since: the tab's text wins.
    const model = editorRef.current?.getModel();
    if (model && model.uri.toString() === uri && model.getValue() !== latest.current.code) {
      settling.current = true;
      model.setValue(latest.current.code);
      settling.current = false;
    }
  }, [uri]);
  useEffect(() => {
    setOpenTabs({
      root: workspaceRoot,
      tabs: latest.current.tabs.map(({ path, dirty }) => ({ path, dirty })),
      activePath: path,
      enabled: codeIntelligence,
      onOpenFile: (...args) => latest.current.onOpenFile(...args),
    });
  }, [workspaceRoot, tabKey, path, codeIntelligence]);
  useEffect(() => {
    if (!restricted) retryUnavailable();
  }, [restricted]);

  // A folder is always open by the time we render here (App shows the
  // full-screen welcome otherwise). The "no file yet" state is a launcher,
  // not a dead end: each row is a real action with its chord as a keycap —
  // the empty screen doubles as the shortcut tutorial (the pattern Superset/
  // Orca use for their empty tabs).
  if (!hasFile) {
    return (
      <div
        className="editor-empty"
        style={{
          flex: 1,
          display: "grid",
          placeItems: "center",
          minHeight: 0,
          padding: 24,
          background: "transparent",
        }}
      >
        <div
          style={{
            width: "min(360px, 72vw)",
            textAlign: "center",
            color: "var(--fg-subtle)",
            lineHeight: 1.6,
          }}
        >
          <div
            className="klide-enter-rise"
            style={{
              fontSize: 13,
              color: "var(--fg-dim)",
              fontFamily: "var(--font-mono)",
              letterSpacing: "0.04em",
              textTransform: "uppercase",
              marginBottom: 18,
            }}
          >
            No file open
          </div>
          <div style={{ display: "flex", flexDirection: "column", textAlign: "left" }}>
            {(
              [
                { action: "go-to-file", label: "Go to file" },
                { action: "command-palette", label: "Command palette" },
                { action: "find-in-files", label: "Find in files" },
                { action: "toggle-terminal", label: "Toggle terminal" },
              ] as const
            ).map(({ action, label }, i) => (
              <button
                key={action}
                type="button"
                onClick={() => onEmptyAction?.(action)}
                className="klide-enter-rise"
                style={{
                  ["--enter-delay" as string]: `${60 + i * 40}ms`,
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  height: 34,
                  padding: "0 10px",
                  borderRadius: "var(--radius-md)",
                  color: "var(--fg-subtle)",
                  fontSize: 12.5,
                  textAlign: "left",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--bg-hover)";
                  e.currentTarget.style.color = "var(--fg-strong)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "transparent";
                  e.currentTarget.style.color = "var(--fg-subtle)";
                }}
              >
                <span style={{ flex: 1, minWidth: 0 }}>{label}</span>
                <Kbd keys={keysFor(action)} />
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="editor-host" style={{ flex: 1, minHeight: 0 }}>
      <Editor
        height="100%"
        path={uri}
        language={language}
        theme={editorTheme}
        beforeMount={prepareMonaco}
        onMount={(editor) => {
          editorRef.current = editor;
          onEditorMount?.(editor);
          publish();
          // The chat hears of a selection once it is made: on release for the
          // mouse, after a pause for the keyboard. Losing it shows at once.
          let pressed = false;
          let pause = 0;
          const release = () => {
            window.removeEventListener("mouseup", release);
            pressed = false;
            // Monaco settles the selection on the same event.
            pause = window.setTimeout(publish);
          };
          editor.onMouseDown(() => {
            pressed = true;
            window.addEventListener("mouseup", release);
          });
          editor.onDidChangeCursorSelection(({ selection }) => {
            window.clearTimeout(pause);
            if (selection.isEmpty()) publish();
            else if (!pressed) pause = window.setTimeout(publish, 250);
          });
          // Monaco closes Find on Esc only while the caret is in the file. From
          // anywhere else it stayed open, so it closes here too, unless that
          // place had its own use for the key. The caret stays where it was.
          const closeFind = (e: KeyboardEvent) => {
            if (e.key !== "Escape" || e.defaultPrevented) return;
            if (!editor.getDomNode()?.querySelector(".find-widget.visible")) return;
            const from = document.activeElement;
            editor.trigger("escape", "closeFindWidget", null);
            if (from instanceof HTMLElement && from !== document.body) from.focus();
          };
          window.addEventListener("keydown", closeFind);
          editor.onDidDispose(() => {
            window.clearTimeout(pause);
            window.removeEventListener("mouseup", release);
            window.removeEventListener("keydown", closeFind);
          });
          editor.addAction({
            id: "klide.addToChat",
            label: "Add to Chat",
            keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyL],
            contextMenuGroupId: "navigation",
            contextMenuOrder: 0,
            run: () => {
              publish();
              addSelectionToChat();
            },
          });
        }}
        value={code}
        onChange={(v) => {
          if (!settling.current) onChange(v ?? "");
        }}
        options={{
          automaticLayout: true,
          minimap: {
            enabled: minimap,
            side: "right",
            renderCharacters: false,
            showSlider: "mouseover",
            maxColumn: 90,
          },
          fontSize,
          fontFamily:
            "Monaspace Neon, Monaspace Argon, Monaspace, SF Mono, JetBrains Mono, ui-monospace, monospace",
          fontLigatures: true,
          // Air between the lines (a value under 8 multiplies the font size).
          lineHeight: 1.7,
          // The current line shows by its darker number, not by a block.
          renderLineHighlight: "none",
          cursorWidth: 2,
          cursorBlinking: "smooth",
          cursorSmoothCaretAnimation: "on",
          // With the minimap on, a wider lane keeps it off the edge; the bar
          // itself stays slim.
          overviewRulerBorder: false,
          scrollbar: { verticalScrollbarSize: minimap ? 20 : 10, verticalSliderSize: 8, horizontalScrollbarSize: 10, useShadows: false },
          scrollBeyondLastLine: false,
          padding: { top: 12 },
          lineNumbers: lineNumbers ? "on" : "off",
          lineNumbersMinChars: lineNumbers ? 3 : 0,
          wordWrap: wordWrap ? "on" : "off",
          glyphMargin: false,
          overviewRulerLanes: minimap ? 3 : 0,
          hideCursorInOverviewRuler: !minimap,
          smoothScrolling: true,
          // Suggestions while typing come from the language (TypeScript,
          // Rust…) and the words of this file only — never every word of
          // every open tab — and prose (Markdown, plain text) gets none.
          quickSuggestions: PROSE_LANGUAGES.has(language) ? false : { other: true, comments: false, strings: false },
          wordBasedSuggestions: "currentDocument",
          // The suggest list and hovers can be wider than a narrow editor;
          // let them overflow it instead of being shifted left and clipped.
          fixedOverflowWidgets: true,
          // Suggestions sit like a Klide menu: its row height, names without
          // a symbol icon in front of each.
          suggestLineHeight: 26,
          suggestFontSize: 12.5,
          suggest: { showIcons: false },
        }}
      />
    </div>
  );
}
