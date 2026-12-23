import { useMemo, useState } from "react";
import { ChevronIcon } from "../icons";
import { DiffView, diffFromContents } from "./diffView";

export type PendingEdit = {
  path: string;
  oldContent: string;
  newContent: string;
  isCreate: boolean;
  /** Optional advisory note from the harness (e.g. a staleness warning when
   *  the file changed since the agent last read it). Shown as a banner. */
  reason?: string;
};

type Props = {
  edit: PendingEdit;
  /** Absent when the edit already landed (`onRevert`). */
  onApply?: () => void;
  /** "Validate all": apply this edit and stop asking — the harness auto-applies
   *  the rest of the run's edits and the conversation's rung flips to
   *  auto-accept. Omit to hide the control (no rung to flip). */
  onApplyAll?: () => void;
  onReject?: () => void;
  /** The edit is already on disk: the card offers only to undo it. */
  onRevert?: () => void;
  /** The edit was reverted: the card offers to put it back. */
  onReapply?: () => void;
  /** Open the repository the edit lives in on the Git panel. */
  onOpenInGit?: () => void;
  /** "Request changes": reject with review feedback attached — the harness
   *  hands the note to the model so it revises the edit instead of dropping
   *  it. Shown as a quiet input under the expanded diff. */
  onRequestChanges?: (note: string) => void;
  /** Open the full side-by-side diff in the Monaco editor. When provided, the
   *  ⤢ action opens there (syntax-highlighted); the inline hunk peek stays
   *  available by clicking the filename. Without it, ⤢ toggles the inline diff. */
  onOpenChanges?: () => void;
};

/** A quiet text action — the card's secondary controls. */
function TextAction({ label, title, onClick, disabled, tone }: { label: string; title?: string; onClick: () => void; disabled?: boolean; tone?: "danger" }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className="klide-diff-card-action"
      data-tone={tone}
    >
      {label}
    </button>
  );
}

/** File edit / creation review in Klide's own shape: one rounded group on the
 *  content surface — the file and its count on one line, Reject / Apply on
 *  the right, the hunks under a hairline. A chevron folds and opens them. */
export function InlineDiffReview({ edit, onApply, onApplyAll, onReject, onRevert, onReapply, onOpenInGit, onRequestChanges, onOpenChanges }: Props) {
  // The Git panel's renderer: dual gutters, word highlights, quiet hunk bands.
  const { blocks, added, removed } = useMemo(
    () => diffFromContents(edit.oldContent, edit.newContent),
    [edit.oldContent, edit.newContent]
  );
  // An edit waiting for an answer shows what it changes; one already on disk
  // stays folded.
  const [expanded, setExpanded] = useState(!!onApply);
  const [note, setNote] = useState("");

  const requestChanges = () => {
    const trimmed = note.trim();
    if (!trimmed || !onRequestChanges) return;
    onRequestChanges(trimmed);
    setNote("");
  };

  const slash = edit.path.lastIndexOf("/");
  const dir = slash >= 0 ? edit.path.slice(0, slash + 1) : "";
  const name = slash >= 0 ? edit.path.slice(slash + 1) : edit.path;

  return (
    <div className="ai-qa-card klide-diff-card" data-open={expanded}>
      {/* In a narrow panel the actions take a line of their own, under the file. */}
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 10px", padding: "8px 8px 8px 14px", minWidth: 0 }}>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          title={edit.path}
          style={{ display: "flex", alignItems: "center", gap: 8, flex: "1 1 auto", minHeight: 28, minWidth: 0, padding: 0, border: "none", background: "transparent", font: "inherit", textAlign: "left", cursor: "default" }}
        >
          <ChevronIcon open={expanded} size={12} style={{ flexShrink: 0, color: "var(--fg-dim)", transition: "transform var(--motion-med) var(--ease-soft)" }} />
          <span style={{ display: "flex", minWidth: 0, fontSize: 13, whiteSpace: "nowrap" }}>
            <span style={{ color: "var(--fg-dim)", overflow: "hidden", textOverflow: "ellipsis", direction: "rtl", minWidth: 0 }}><bdi>{dir}</bdi></span>
            <span style={{ color: "var(--fg-strong)", overflow: "hidden", textOverflow: "ellipsis", flexShrink: 0, maxWidth: "100%" }}>{name}</span>
          </span>
          {edit.isCreate && <span style={{ flexShrink: 0, fontSize: 12, color: "var(--fg-dim)" }}>new</span>}
          <span style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: 11, display: "flex", gap: 6, fontVariantNumeric: "tabular-nums" }}>
            {added > 0 && <span style={{ color: "var(--diff-add)" }}>+{added}</span>}
            {removed > 0 && <span style={{ color: "var(--diff-remove)" }}>−{removed}</span>}
          </span>
        </button>
        <span style={{ flexShrink: 0, marginLeft: "auto", display: "flex", alignItems: "center", gap: 4 }}>
          {onOpenInGit && <TextAction label="Open in Git" onClick={onOpenInGit} />}
          {onReapply ? (
            <>
              <span style={{ padding: "0 6px", fontSize: 12.5, color: "var(--fg-dim)" }}>Reverted</span>
              <button type="button" className="klide-diff-card-apply" onClick={onReapply}>Apply</button>
            </>
          ) : onRevert ? (
            <TextAction label="Revert" title="Put the file back the way it was before this edit" onClick={onRevert} tone="danger" />
          ) : (
            <>
              {onReject && <TextAction label="Reject" onClick={onReject} tone="danger" />}
              {onApplyAll && <TextAction label="Apply all" title="Apply, and auto-accept the rest of this conversation's edits" onClick={onApplyAll} />}
              {onApply && <button type="button" className="klide-diff-card-apply" onClick={onApply}>Apply</button>}
            </>
          )}
        </span>
      </div>

      {expanded && (
        <div style={{ borderTop: "1px solid var(--border)", display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 10, padding: "10px 14px 12px" }}>
          {edit.reason && (
            <div style={{ fontSize: 12, lineHeight: 1.45, color: "var(--fg-subtle)" }}>{edit.reason}</div>
          )}
          <div className="klide-scroll-slim" style={{ maxHeight: 260, overflow: "auto" }}>
            <DiffView blocks={blocks} limit={Infinity} inset={false} flush compact />
          </div>
          {(onRequestChanges || onOpenChanges) && (
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 8px" }}>
              {onRequestChanges && (
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      requestChanges();
                    }
                  }}
                  placeholder="Ask for changes…"
                  aria-label="Feedback for the agent — Enter rejects and asks for a revision"
                  className="klide-diff-card-input"
                />
              )}
              {onRequestChanges && note.trim() && <TextAction label="Request changes" title="Reject this edit and send the feedback to the agent" onClick={requestChanges} />}
              {onOpenChanges && <span style={{ marginLeft: "auto" }}><TextAction label="Open in editor" onClick={onOpenChanges} /></span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
