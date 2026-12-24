import "./library/library.css";
import "./memoryPanel.css";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { useModalFocus } from "../hooks/useModalFocus";
import { MemoryPanel } from "./MemoryPanel";
import { Z } from "../zLayers";
import { CloseIcon, LibraryIcon } from "../icons";
import { useMemoryReviewCount } from "../hooks/useMemoryReviewCount";
import type { Skill } from "../skills";

const SkillsModal = lazy(() => import("./SkillsModal").then((m) => ({ default: m.SkillsModal })));

export type LibrarySection = "memory" | "skills";

/** What the Skills tab edits. Absent where the Library is opened only for
 *  Foundations, and then the tab is not offered. */
export type LibrarySkills = {
  skills: Skill[];
  onChange: (skills: Skill[]) => void;
  onReloadFilesystemSkills: () => Promise<void> | void;
};

type Props = {
  initialSection?: LibrarySection;
  /** Told when the person picks another tab, so whoever opened the Library
   *  knows which tab is showing (a later "open on Skills" must still land). */
  onSectionChange?: (section: LibrarySection) => void;
  skills?: LibrarySkills;
  open: boolean;
  workspaceRoot: string | null;
  /** Bumped when the AI panel writes a new entry, to force a refresh. */
  refreshKey?: number;
  /** The model Memory's Tidy up uses (the app's current default). */
  tidyModel?: { provider: string; model: string; label: string } | null;
  /** Settings › API keys, offered on a hosted provider Tidy's menu shows keyless. */
  onOpenKeySettings?: () => void;
  /** Open a newly proposed lesson directly in the existing review editor. */
  initialDraftId?: string | null;
  /** Open a memory entry's raw markdown as an editor tab. */
  onOpenInEditor?: (path: string, root?: string) => Promise<void>;
  /** Open a source file referenced by a memory entry. */
  onOpenTouchedFile?: (path: string) => void;
  onClose: () => void;
};

// The Library — what Kit brings into every run, behind one destination:
// Foundations (Project Memory: what it knows) and Skills (how it works). A centered overlay so the
// list+detail layouts have the room they need. Escape closes; clicking the
// backdrop closes.
export function LibraryModal({
  open,
  workspaceRoot,
  initialSection = "memory",
  onSectionChange,
  skills,
  refreshKey = 0,
  tidyModel = null,
  onOpenKeySettings,
  initialDraftId,
  onOpenInEditor,
  onOpenTouchedFile,
  onClose,
}: Props) {
  const modalRoot = useRef<HTMLDivElement>(null);
  useModalFocus(modalRoot, open);
  // The root again, as state: menus inside mount in it (`portalContainer`).
  const [dialog, setDialog] = useState<HTMLDivElement | null>(null);
  const [section, setSectionState] = useState(initialSection);
  function setSection(next: LibrarySection) {
    setSectionState(next);
    onSectionChange?.(next);
  }
  useEffect(() => { if (open) setSectionState(initialSection); }, [open, initialSection]);
  const reviewCount = useMemoryReviewCount(open ? workspaceRoot : null);
  const sections: { id: LibrarySection; label: string; waiting?: number }[] = [
    { id: "memory", label: "Foundations", waiting: reviewCount },
    ...(skills ? [{ id: "skills" as const, label: "Skills" }] : []),
  ];
  function close() {
    onClose();
  }
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      // The Skills tab answers Escape itself: it first leaves an open edit,
      // and only then closes the Library through `close`.
      if (section === "skills") return;
      // An open menu already took this Escape.
      if (e.defaultPrevented) return;
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (e.key === "Escape" && dialogs[dialogs.length - 1] === modalRoot.current) close();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, section]);

  const attachRoot = useCallback((el: HTMLDivElement | null) => {
    modalRoot.current = el;
    setDialog(el);
  }, []);

  if (!open) return null;

  return (
    <div
      ref={attachRoot}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Library"
      onClick={close}
      className="library-scrim"
      style={{ zIndex: Z.modal }}
    >
      <div
        className="floating-panel library-window"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="library-header">
          <span className="library-title"><LibraryIcon size={16} />Library</span>
          <div className="klide-segmented library-tabs" style={{ "--seg-count": sections.length, "--seg-index": Math.max(0, sections.findIndex((s) => s.id === section)) } as CSSProperties} role="tablist" aria-label="Library sections" onKeyDown={event => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const at = sections.findIndex((s) => s.id === section);
            const index = event.key === "Home" ? 0
              : event.key === "End" ? sections.length - 1
              : (at + (event.key === "ArrowRight" ? 1 : -1) + sections.length) % sections.length;
            setSection(sections[index].id);
            event.currentTarget.querySelectorAll<HTMLButtonElement>("button")[index]?.focus();
          }}>
            <span className="klide-segmented-thumb" aria-hidden="true" />
            {sections.map((s) => (
              <button key={s.id} className="klide-segmented-seg" data-active={section === s.id || undefined} type="button" role="tab" aria-selected={section === s.id} tabIndex={section === s.id ? 0 : -1} onClick={() => setSection(s.id)}>
                {s.label}
                {s.waiting ? <span className="klide-segmented-count" title={`${s.waiting} to review`} aria-label={`${s.waiting} to review`}>{s.waiting}</span> : null}
              </button>
            ))}
          </div>
          <button type="button" className="library-close" onClick={close} aria-label="Close"><CloseIcon size={16} /></button>
        </header>

        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
          }}
        >
          <div hidden={section !== "memory"} style={{ flex: 1, minHeight: 0, display: section === "memory" ? "flex" : "none" }}>
            <MemoryPanel
              workspaceRoot={workspaceRoot}
              refreshKey={refreshKey}
              tidyModel={tidyModel}
              onOpenKeySettings={onOpenKeySettings}
              portalContainer={dialog}
              initialDraftId={initialDraftId}
              onOpenInEditor={onOpenInEditor}
              onOpenTouchedFile={onOpenTouchedFile}
            />
          </div>
          {skills && section === "skills" ? (
            <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
              <Suspense fallback={null}>
                <SkillsModal
                  open
                  embedded
                  skills={skills.skills}
                  onChange={skills.onChange}
                  onReloadFilesystemSkills={skills.onReloadFilesystemSkills}
                  onClose={close}
                />
              </Suspense>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
