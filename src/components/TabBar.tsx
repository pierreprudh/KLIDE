import { Fragment, useEffect, useRef } from "react";
import { AgentMark, FileTypeIcon, isAgentFile } from "./fileMarks";
import { CloseIcon } from "../icons";

type Tab = { path: string; dirty: boolean; externalChanged?: boolean };
type Props = {
  tabs: Tab[];
  activeIdx: number;
  onSelect: (i: number) => void;
  onClose: (i: number) => void;
  workspaceRoot: string | null;
  /** True (default) when the strip is the top-most chrome beside the rail,
   *  so its empty run drags the window. A strip inside a pane (free mode's
   *  editor dock) passes false: grabbing it must not move the window. */
  dragsWindow?: boolean;
  /** "raised" (default): the desktop strip described below. "workspace": the
   *  Workspace style's strip — the tabs in one soft grey group on the chrome,
   *  the open file white and grown into the editor card under it
   *  (`.klide-etabs-*`, mirroring `.klide-ws-*`). */
  variant?: "raised" | "workspace";
};

// One desktop-style strip for every editor: its own shade (--tab-strip-bg),
// full-height tabs split by short hairlines, and the active tab cut out of it
// in the editor's colour (--editor-bg), flared into the strip at its bottom
// corners (.klide-tab-raised), so tab and code read as one surface.

function displayPath(path: string, workspaceRoot: string | null): string {
  if (workspaceRoot && path.startsWith(`${workspaceRoot}/`)) {
    return path.slice(workspaceRoot.length + 1);
  }
  return path;
}

/** Arrow / Home / End move between tabs, Enter or Space opens one, Delete
 *  or Backspace closes it — the same keys for both strips. */
function tabKeyDown(
  e: React.KeyboardEvent<HTMLElement>,
  i: number,
  onSelect: (i: number) => void,
  onClose: (i: number) => void,
) {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(i); return; }
  if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); onClose(i); return; }
  const strip = e.currentTarget.closest('[role="tablist"]');
  const tabEls = strip ? Array.from(strip.querySelectorAll<HTMLElement>('[role="tab"]')) : [];
  const at = tabEls.indexOf(e.currentTarget);
  let next = -1;
  if (e.key === "ArrowRight") next = (at + 1) % tabEls.length;
  else if (e.key === "ArrowLeft") next = (at - 1 + tabEls.length) % tabEls.length;
  else if (e.key === "Home") next = 0;
  else if (e.key === "End") next = tabEls.length - 1;
  if (next >= 0 && tabEls.length > 0) { e.preventDefault(); onSelect(next); tabEls[next]?.focus(); }
}

/** A tab's mark and its unsaved / changed-on-disk dot, shared by both strips. */
function TabMark({ path, filename }: { path: string; filename: string }) {
  const isAgent = isAgentFile(path);
  return (
    <span aria-hidden="true" style={{ flexShrink: 0, display: "inline-flex", color: isAgent ? "var(--accent-strong)" : undefined }}>
      {isAgent ? <AgentMark size={11} /> : <FileTypeIcon name={filename} size={13} />}
    </span>
  );
}

function TabState({ tab }: { tab: Tab }) {
  if (tab.externalChanged) {
    return <span className="klide-etabs-state" title="Changed on disk — review before saving" aria-label="Changed on disk" style={{ color: "var(--warning)" }}>•</span>;
  }
  if (tab.dirty) {
    return <span className="klide-etabs-state" aria-label="Unsaved" style={{ color: "var(--accent-strong)" }}>•</span>;
  }
  return null;
}

function WorkspaceTabs({ tabs, activeIdx, onSelect, onClose, workspaceRoot }: Props) {
  const stripRef = useRef<HTMLDivElement>(null);

  // A mouse wheel scrolls a crowded strip sideways, as in every editor; a
  // trackpad's own horizontal swipe passes through untouched. Non-passive so
  // the page under the strip doesn't scroll too.
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const onWheel = (e: WheelEvent) => {
      if (strip.scrollWidth <= strip.clientWidth) return;
      if (Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      e.preventDefault();
      strip.scrollLeft += e.deltaY;
    };
    strip.addEventListener("wheel", onWheel, { passive: false });
    return () => strip.removeEventListener("wheel", onWheel);
  }, []);

  // The open file is always in view: opening or switching to a tab past the
  // strip's edge scrolls it in.
  const activePath = tabs[activeIdx]?.path;
  useEffect(() => {
    const strip = stripRef.current;
    const tab = strip?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!strip || !tab) return;
    const left = tab.offsetLeft - 12;
    const right = tab.offsetLeft + tab.offsetWidth + 12;
    if (left < strip.scrollLeft) strip.scrollTo({ left, behavior: "smooth" });
    else if (right > strip.scrollLeft + strip.clientWidth) {
      strip.scrollTo({ left: right - strip.clientWidth, behavior: "smooth" });
    }
  }, [activePath, tabs.length]);

  return (
    <div ref={stripRef} className="klide-etabs-strip chrome-enter" role="tablist" aria-label="Open editors" data-tauri-drag-region>
      <div className="klide-etabs-group">
        {tabs.map((t, i) => {
          const isActive = i === activeIdx;
          const relative = displayPath(t.path, workspaceRoot);
          const filename = relative.split("/").pop() ?? relative;
          return (
            <div
              key={t.path}
              role="tab"
              id={`klide-tab-${i}`}
              aria-selected={isActive}
              tabIndex={isActive ? 0 : -1}
              title={relative}
              data-active={isActive}
              className={isActive ? "klide-tab klide-etabs-tab klide-etabs-current" : "klide-tab klide-etabs-tab"}
              onClick={() => onSelect(i)}
              onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); onClose(i); } }}
              onKeyDown={(e) => tabKeyDown(e, i, onSelect, onClose)}
            >
              <TabMark path={t.path} filename={filename} />
              <span className="klide-etabs-title">{filename}</span>
              <TabState tab={t} />
              <button
                type="button"
                className="klide-tab-close klide-etabs-close"
                aria-label={`Close ${filename}`}
                title="Close"
                onClick={(e) => { e.stopPropagation(); onClose(i); }}
              >
                <CloseIcon size={11} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function TabBar(props: Props) {
  const { tabs, activeIdx, onSelect, onClose, workspaceRoot, dragsWindow = true, variant = "raised" } = props;
  if (variant === "workspace") {
    return <WorkspaceTabs {...props} />;
  }
  if (tabs.length === 0) {
    return null;
  }

  // Past a handful of tabs, full-width tabs with folder hints stop scanning
  // well and shove the strip into a long horizontal scroll. Crowded tabs
  // compress instead: tighter padding, no folder hint, and they may shrink
  // down to a floor before the strip finally scrolls.
  const crowded = tabs.length >= 5;

  return (
    <div
      className="chrome-enter"
      role="tablist"
      aria-label="Open editors"
      // Like a Mac toolbar, the strip's empty run drags the window; tabs are
      // their own event targets and keep their clicks.
      data-tauri-drag-region={dragsWindow ? true : undefined}
      style={{
        position: "relative",
        height: "var(--size-tab-strip)",
        background: "var(--tab-strip-bg)",
        display: "flex",
        alignItems: "flex-end",
        overflowX: "auto",
        flexShrink: 0,
        padding: "0 8px",
      }}
    >
      {tabs.map((t, i) => {
        const isActive = i === activeIdx;
        const relative = displayPath(t.path, workspaceRoot);
        const filename = relative.split("/").pop() ?? relative;
        const isAgent = isAgentFile(t.path);
        const folder = relative.includes("/")
          ? relative.split("/").slice(0, -1).join("/")
          : "";
        // A short hairline between two resting tabs; none beside the active
        // tab, whose own shape already separates it.
        const separated = i > 0 && !isActive && i - 1 !== activeIdx;
        return (
          <Fragment key={t.path}>
          {separated && (
            <span
              aria-hidden="true"
              style={{ width: 0, height: 16, marginBottom: 8, flexShrink: 0, borderLeft: "var(--hairline)" }}
            />
          )}
          <div
            onClick={() => onSelect(i)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(i); return; }
              if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); onClose(i); return; }
              const strip = e.currentTarget.parentElement;
              const tabEls = strip ? Array.from(strip.querySelectorAll<HTMLElement>('[role="tab"]')) : [];
              const at = tabEls.indexOf(e.currentTarget);
              let next = -1;
              if (e.key === "ArrowRight") next = (at + 1) % tabEls.length;
              else if (e.key === "ArrowLeft") next = (at - 1 + tabEls.length) % tabEls.length;
              else if (e.key === "Home") next = 0;
              else if (e.key === "End") next = tabEls.length - 1;
              if (next >= 0 && tabEls.length > 0) { e.preventDefault(); onSelect(next); tabEls[next]?.focus(); }
            }}
            role="tab"
            id={`klide-tab-${i}`}
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            title={relative}
            data-active={isActive}
            className="klide-tab klide-tab-raised"
            style={{
              display: "flex",
              alignItems: "center",
              height: 32,
              padding: crowded ? "0 10px 0 12px" : "0 10px 0 14px",
              zIndex: isActive ? 1 : undefined,
              gap: 8,
              position: "relative",
              // The active tab is the editor's own surface with no outline —
              // the strip's shade around it draws the shape.
              background: isActive ? "var(--editor-bg)" : "transparent",
              border: "var(--line-w) solid transparent",
              borderRadius: "8px 8px 0 0",
              color: isActive ? "var(--fg-strong)" : "var(--fg-subtle)",
              fontSize: 13,
              fontWeight: isActive ? 500 : 400,
              cursor: "default",
              minWidth: crowded ? 72 : 0,
              maxWidth: crowded ? 170 : 240,
              flexShrink: crowded ? 1 : 0,
              transition:
                "background var(--motion-slow) var(--ease-soft), color var(--motion-slow) var(--ease-soft)",
            }}
            onMouseEnter={(e) => {
              if (!isActive) {
                e.currentTarget.style.color = "var(--fg-strong)";
                e.currentTarget.style.background =
                  "color-mix(in srgb, var(--bg-hover) 45%, transparent)";
              }
            }}
            onMouseLeave={(e) => {
              if (!isActive) {
                e.currentTarget.style.color = "var(--fg-subtle)";
                e.currentTarget.style.background = "transparent";
              }
            }}
          >
            {/* Real file-type icon — the Explorer's set, at tab scale. Agent
                context files keep their accent star instead: spotting the
                file that steers the agent beats knowing it's markdown. */}
            <span
              aria-hidden="true"
              style={{
                flexShrink: 0,
                display: "inline-flex",
                marginRight: -2,
                color: isAgent ? "var(--accent-strong)" : undefined,
              }}
            >
              {isAgent ? <AgentMark size={11} /> : <FileTypeIcon name={filename} size={13} />}
            </span>
            <span
              style={{
                flex: "0 1 auto",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                minWidth: 0,
              }}
            >
              {filename}
            </span>
            {t.externalChanged ? (
              // Conflict takes precedence over the dirty dot: the file changed
              // on disk while open. Same glyph as the dirty indicator, but in
              // warning color — review before saving over it.
              <span
                title="Changed on disk — review before saving"
                aria-label="Changed on disk"
                style={{ color: "var(--warning)", flexShrink: 0, marginLeft: -2 }}
              >
                •
              </span>
            ) : t.dirty ? (
              <span
                style={{ color: "var(--accent-strong)", flexShrink: 0, marginLeft: -2 }}
              >
                •
              </span>
            ) : null}
            {folder && !crowded && (
              <span
                style={{
                  flex: "0 1 auto",
                  color: "var(--fg-subtle)",
                  fontSize: 11,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  minWidth: 0,
                  maxWidth: 86,
                }}
              >
                {folder}
              </span>
            )}
            <button
              onClick={(e) => {
                e.stopPropagation();
                onClose(i);
              }}
              title="Close"
              aria-label="Close tab"
              className="klide-tab-close"
              style={{
                color: "var(--fg-subtle)",
                width: 24,
                height: 24,
                flexShrink: 0,
                display: "grid",
                placeItems: "center",
                borderRadius: "var(--radius-xs)",
                fontSize: 14,
                lineHeight: 1,
                transition:
                  "background var(--motion-med) var(--ease-out), color var(--motion-med) var(--ease-out), transform var(--motion-fast) var(--ease-out), opacity var(--motion-fast) var(--ease-out)",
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
              ×
            </button>
          </div>
          </Fragment>
        );
      })}
    </div>
  );
}
