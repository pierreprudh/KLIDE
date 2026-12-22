import { GitIcon } from "../icons";
import { getThemeMeta, type ThemeId } from "../theme";
import { keysFor } from "../shortcuts";
import { LayoutBento } from "./LayoutBento";
import { Tooltip } from "./Tooltip";
import { AgentMark } from "./fileMarks";
import { useNeedsYouIds } from "../runAttention";
import { useWorkspaceTrust, restrictedFolderMessage } from "../workspaceTrust";
import type { GridLayout } from "../gridLayouts";
import type { GitStatus } from "../gitTypes";
import { notify } from "../toast";
import { errMessage } from "../errors";
import { languageStatusLabel, useLanguageStatus } from "../lsp/status";

type Props = {
  path: string | null;
  language: string | null;
  workspaceRoot: string | null;
  fileNotice: string | null;
  gitStatus: GitStatus | null;
  terminalVisible: boolean;
  onToggleTerminal: () => void;
  gridLayouts: GridLayout[];
  activeGridId: string | null;
  anchoredLayout: boolean;
  focusMode: boolean;
  onSetFocusMode: (on: boolean) => void;
  onApplyGrid: (id: string) => void;
  onExitGrid: () => void;
  onSetAnchored: (anchored: boolean) => void;
  onOpenGrid: () => void;
  theme: ThemeId;
  autoTheme: boolean;
  onToggleTheme: () => void;
  onResetLayout: () => void;
  /** Terminal / layout / reset controls only make sense on the workbench —
   *  full-screen surfaces (Git Review, Mission Control) hide them. */
  showLayoutControls?: boolean;
  /** Free layout only: the docked editor is folded away with documents still
   *  open. The status bar is where they wait (Zed folds docks to nothing;
   *  Obsidian leaves a toolbar chevron — no second rail). Click reopens. */
  foldedEditor?: { files: number; agentFile: string | null; onOpen: () => void } | null;
  /** Opens Mission Control, where the Needs-you queue lives. */
  onOpenRuns?: () => void;
};

function TerminalIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M5 8l3 3-3 3" />
      <path d="M12 16h6" />
    </svg>
  );
}


function relativePath(path: string | null, workspaceRoot: string | null): string | null {
  if (!path) return null;
  if (workspaceRoot && path.startsWith(`${workspaceRoot}/`)) {
    return path.slice(workspaceRoot.length + 1);
  }
  return path;
}

export function StatusBar({
  path,
  language,
  workspaceRoot,
  fileNotice,
  gitStatus,
  terminalVisible,
  onToggleTerminal,
  gridLayouts,
  activeGridId,
  anchoredLayout,
  focusMode,
  onSetFocusMode,
  onApplyGrid,
  onExitGrid,
  onSetAnchored,
  onOpenGrid,
  theme,
  autoTheme,
  onToggleTheme,
  onResetLayout,
  showLayoutControls = true,
  foldedEditor = null,
  onOpenRuns,
}: Props) {
  const display = relativePath(path, workspaceRoot);
  const filename = path?.split("/").pop() ?? null;
  const themeMeta = getThemeMeta(theme);
  // Cross-workspace runs waiting on the user, and this workspace's trust —
  // both are state that must stay visible, not just remembered.
  const needsYouCount = useNeedsYouIds().size;
  const languageStatus = useLanguageStatus();
  const intelligence = languageStatusLabel(languageStatus);
  const { restricted, gitPaused, trustFolder } = useWorkspaceTrust(workspaceRoot);
  return (
    <footer
      style={{
        height: "var(--size-status-bar)",
        // It's the last child of the shell column now, so it has to opt out of
        // the flex shrink the views above it absorb.
        flexShrink: 0,
        background: "color-mix(in srgb, var(--bg-elevated) 88%, transparent)",
        borderTop: "1px solid var(--border)",
        display: "flex",
        alignItems: "center",
        padding: "0 10px",
        gap: 10,
        fontSize: 11,
        color: "var(--fg-subtle)",
        fontFamily: "var(--font-ui)",
        backdropFilter: "blur(12px)",
        WebkitBackdropFilter: "blur(12px)",
      }}
    >
      {display && (
        <span
          title={display}
          style={{
            color: filename ? "var(--fg)" : "var(--fg-subtle)",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
            maxWidth: "42vw",
            fontWeight: filename ? 500 : 400,
            letterSpacing: "-0.005em",
          }}
        >
          {display}
        </span>
      )}
      {language && (
        <Tooltip label={languageStatus?.state === "off" ? languageStatus.reason : null}>
          <span
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: 10.5,
              color: "var(--fg-subtle)",
              whiteSpace: "nowrap",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {language}
            {intelligence && ` · ${intelligence}`}
          </span>
        </Tooltip>
      )}
      {gitStatus && (
        <span
          title={`${gitStatus.branch} · ${gitStatus.files.length} ${
            gitStatus.files.length === 1 ? "change" : "changes"
          }`}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 5,
            color: gitStatus.files.length > 0 ? "var(--accent)" : "var(--fg-subtle)",
            minWidth: 0,
            whiteSpace: "nowrap",
            fontFamily: "var(--font-mono)",
            fontSize: 10.5,
          }}
        >
          <GitIcon size={13} />
          <span
            style={{
              maxWidth: 140,
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {gitStatus.branch}
          </span>
          <span style={{ color: "var(--fg-dim)" }}>·</span>
          <span style={{ fontVariantNumeric: "tabular-nums" }}>{gitStatus.files.length}</span>
        </span>
      )}
      {fileNotice && (
        <span
          title={fileNotice}
          style={{
            color: fileNotice.includes("changed") || fileNotice.includes("unavailable")
              ? "var(--warning)"
              : "var(--fg-subtle)",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
            maxWidth: "22vw",
          }}
        >
          {fileNotice}
        </span>
      )}
      <div style={{ flex: 1 }} />
      {needsYouCount > 0 && onOpenRuns && (
        <Tooltip label={`${needsYouCount} run${needsYouCount === 1 ? "" : "s"} need${needsYouCount === 1 ? "s" : ""} you — open Mission Control`}>
          <button
            onClick={onOpenRuns}
            aria-label={`${needsYouCount} run${needsYouCount === 1 ? "" : "s"} need${needsYouCount === 1 ? "s" : ""} your attention`}
            className="klide-status-chip-btn"
            style={{ color: "var(--accent)" }}
          >
            Needs you · {needsYouCount}
          </button>
        </Tooltip>
      )}
      {restricted && (
        <Tooltip label={`${restrictedFolderMessage(gitPaused)} Click to trust this folder.`}>
          <button
            onClick={() =>
              trustFolder().catch((error: unknown) =>
                notify(`Couldn't trust this folder: ${errMessage(error)}`, { tone: "error" }),
              )
            }
            aria-label={`Restricted folder — click to trust ${workspaceRoot ?? "this folder"}`}
            className="klide-status-chip-btn"
            style={{ color: "var(--warning)" }}
          >
            Restricted
          </button>
        </Tooltip>
      )}
      {foldedEditor && (
        <Tooltip
          label={
            foldedEditor.agentFile
              ? `Unfold editor — ${foldedEditor.files} file${foldedEditor.files === 1 ? "" : "s"} open, incl. ${foldedEditor.agentFile}`
              : `Unfold editor — ${foldedEditor.files} file${foldedEditor.files === 1 ? "" : "s"} open`
          }
        >
          <button
            onClick={foldedEditor.onOpen}
            aria-label="Unfold editor"
            className="klide-status-chip-btn"
          >
            {foldedEditor.agentFile && (
              <span aria-hidden style={{ display: "inline-flex", color: "var(--accent)" }}>
                <AgentMark size={10} />
              </span>
            )}
            {foldedEditor.files} file{foldedEditor.files === 1 ? "" : "s"}
          </button>
        </Tooltip>
      )}
      <Tooltip label={autoTheme ? "Cycle theme preference (auto theme is on)" : "Cycle theme"}>
      <button
        onClick={onToggleTheme}
        aria-label="Toggle theme"
        aria-pressed={themeMeta.isDark}
        className="klide-status-chip-btn"
      >
        <span
          aria-hidden
          style={{
            width: 7,
            height: 7,
            borderRadius: "50%",
            background: themeMeta.swatches[2],
            border: "1px solid var(--border)",
          }}
        />
        {autoTheme ? "Auto" : "Theme"} · {themeMeta.name}
      </button>
      </Tooltip>
      {/* Terminal / layout / reset are workbench-only — hidden on full-screen
          surfaces like Git Review. Focus mode also hides the terminal toggle
          (no terminal surface there). */}
      {showLayoutControls && !focusMode && (
        <Tooltip label="Toggle terminal" keys={keysFor("toggle-terminal")}>
        <button
          onClick={onToggleTerminal}
          aria-label="Toggle terminal"
          aria-pressed={terminalVisible}
          className="klide-status-chip-btn"
          data-active={terminalVisible}
        >
          <TerminalIcon />
          Terminal
        </button>
        </Tooltip>
      )}
      {showLayoutControls && (
        <LayoutBento
          gridLayouts={gridLayouts}
          activeGridId={activeGridId}
          anchored={anchoredLayout}
          focused={focusMode}
          onSetFocus={onSetFocusMode}
          onApplyGrid={onApplyGrid}
          onExitGrid={onExitGrid}
          onSetAnchored={onSetAnchored}
          onOpenGrid={onOpenGrid}
        />
      )}
      {showLayoutControls && !focusMode && (
        <Tooltip label="Reset panel layout to default">
        <button
          onClick={onResetLayout}
          aria-label="Reset panel layout"
          className="klide-status-chip-btn"
        >
          Reset
        </button>
        </Tooltip>
      )}
      {!focusMode && (
        <>
          <span style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--fg-subtle)" }}>UTF-8</span>
          <span style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--fg-subtle)" }}>LF</span>
        </>
      )}
    </footer>
  );
}
