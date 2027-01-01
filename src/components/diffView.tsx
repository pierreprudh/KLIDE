// The one diff renderer — shared by the staging pane (GitReview), the
// commit detail pane (GitHistoryGraph), the artifact inspector, an agent's
// inline edit review (InlineDiffReview) and a run's result card
// (CompletionCard), so every diff in Klide reads the same way.
//
// Modeled on what makes GitHub / Tower / Fork diffs digestible: dual
// line-number gutters, a separated sign column so code indentation aligns,
// word-level highlighting inside changed line pairs, collapsible per-file
// sections, and hunk gaps as quiet "···" bands instead of raw @@ noise.
// Each file is a hairline card: a code mark and the path over a number
// gutter split from the code by one rule, and a 3px edge marker per changed
// line — solid for added, hatched for removed.
//
// Line comments (Diff Comment → Agent): when a host passes `onLineComment`,
// clicking a line's number gutter selects it (⇧-click extends within the
// file) and an inline composer appears under the selection — the note plus
// its line anchor goes back to the host, which routes it to the running
// agent. A selected line's edge marker turns accent (selection, not state).

import { memo, useLayoutEffect, useState, type ReactNode } from "react";
import { structuredPatch } from "diff";
import { ChevronIcon, OpenInEditorIcon } from "../icons";
import { gitStatusMark } from "../gitStatusMark";
import { FileTypeIcon } from "./fileMarks";
import type { GitImageDiff } from "../ipc/git";
import { ImageDiffView } from "./ImageDiffView";
import {
  commentFromBlocks,
  fileOfBlock,
  type DiffLineComment,
} from "../diffComments";

export type DiffBlock =
  | { kind: "file"; path: string }
  | { kind: "hunk"; text: string }
  | {
      kind: "line";
      /** Code without the leading +/-/space sign. */
      code: string;
      tone: "add" | "del" | "ctx";
      oldNo: number | null;
      newNo: number | null;
      /** Word-level changed span [start, end) within `code`. */
      hi?: [number, number];
    };

type DiffCodeBlock = Extract<DiffBlock, { kind: "line" }>;

const DIFF_META_RE =
  /^(index |--- |\+\+\+ |new file mode|deleted file mode|old mode|new mode|similarity index|dissimilarity index|rename from|rename to|copy from|copy to|Binary files)/;

export function parseDiffBlocks(lines: string[]): DiffBlock[] {
  const blocks: DiffBlock[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const line of lines) {
    if (line.startsWith("diff --git")) {
      const m = line.match(/ b\/(.+)$/);
      blocks.push({ kind: "file", path: m ? m[1] : line.slice("diff --git ".length) });
      continue;
    }
    if (DIFF_META_RE.test(line)) continue;
    if (line.startsWith("@@")) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) {
        oldNo = Number(m[1]);
        newNo = Number(m[2]);
      }
      blocks.push({ kind: "hunk", text: line.replace(/^@@ .*? @@ ?/, "") });
      continue;
    }
    const tone = line.startsWith("+") ? "add" as const : line.startsWith("-") ? "del" as const : "ctx" as const;
    blocks.push({
      kind: "line",
      code: line.slice(1),
      tone,
      oldNo: tone === "add" ? null : oldNo++,
      newNo: tone === "del" ? null : newNo++,
    });
  }
  markInlineChanges(blocks);
  return blocks;
}

/** Two versions of one file as DiffView blocks — the same hunks, numbering
 *  and word highlights as a git diff, for hosts that hold contents rather
 *  than patch text (an agent's proposed edit). No file block: the host draws
 *  its own header. */
export function diffBlocksFromContents(oldContent: string, newContent: string, context = 3): DiffBlock[] {
  const patch = structuredPatch("a", "b", oldContent, newContent, "", "", { context });
  const lines: string[] = [];
  for (const hunk of patch.hunks) {
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    // "\ No newline at end of file" is patch metadata, not a line of code.
    for (const line of hunk.lines) if (!line.startsWith("\\")) lines.push(line);
  }
  return parseDiffBlocks(lines);
}

/** diffBlocksFromContents plus its counts — what a host needs to draw the
 *  "+N −N" beside the diff. */
export function diffFromContents(oldContent: string, newContent: string): { blocks: DiffBlock[]; added: number; removed: number } {
  const blocks = diffBlocksFromContents(oldContent, newContent);
  let added = 0;
  let removed = 0;
  for (const b of blocks) {
    if (b.kind !== "line") continue;
    if (b.tone === "add") added++;
    else if (b.tone === "del") removed++;
  }
  return { blocks, added, removed };
}

/** Tower-style word-level highlighting: when a run of removed lines is
 *  followed by an equally long run of added lines, each pair almost always
 *  differs in one span — mark it via common prefix/suffix so the eye lands
 *  on what actually changed. */
function markInlineChanges(blocks: DiffBlock[]): void {
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    if (b.kind !== "line" || b.tone !== "del") {
      i++;
      continue;
    }
    let delEnd = i;
    while (delEnd < blocks.length) {
      const d = blocks[delEnd];
      if (d.kind === "line" && d.tone === "del") delEnd++;
      else break;
    }
    let addEnd = delEnd;
    while (addEnd < blocks.length) {
      const a = blocks[addEnd];
      if (a.kind === "line" && a.tone === "add") addEnd++;
      else break;
    }
    if (delEnd - i === addEnd - delEnd) {
      for (let k = 0; k < delEnd - i; k++) {
        const del = blocks[i + k] as DiffCodeBlock;
        const add = blocks[delEnd + k] as DiffCodeBlock;
        const spans = changedSpan(del.code, add.code);
        if (spans) {
          del.hi = spans[0];
          add.hi = spans[1];
        }
      }
    }
    i = addEnd > i ? addEnd : i + 1;
  }
}

/** Common prefix/suffix trim: the changed middle of each side, or null when
 *  the lines are identical or share no shell at all (highlighting everything
 *  is the same as highlighting nothing). */
function changedSpan(a: string, b: string): [[number, number], [number, number]] | null {
  if (a === b) return null;
  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a[p] === b[p]) p++;
  let s = 0;
  while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  if (p === 0 && s === 0) return null;
  return [
    [p, a.length - s],
    [p, b.length - s],
  ];
}

/** File change status as a small stroke icon (Pierre: no bare letters) —
 *  plus/minus/arrow/dot, colored like GitReview's status letters. */
export function FileStatusIcon({ status }: { status: string }) {
  const s = status[0] ?? "M";
  const color =
    s === "A" ? "var(--success)"
    : s === "D" ? "var(--danger)"
    : s === "R" || s === "C" ? "var(--fg-subtle)"
    : "var(--warning)";
  const title =
    s === "A" ? "Added" : s === "D" ? "Deleted" : s === "R" ? "Renamed" : s === "C" ? "Copied" : "Modified";
  return (
    <span title={title} style={{ display: "inline-flex", width: 14, flexShrink: 0, color, justifyContent: "center" }}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        {s === "A" ? (
          <><path d="M12 5v14" /><path d="M5 12h14" /></>
        ) : s === "D" ? (
          <path d="M5 12h14" />
        ) : s === "R" || s === "C" ? (
          <><path d="M5 12h14" /><path d="M13 6l6 6-6 6" /></>
        ) : (
          // Modified: filled dot — VS Code's convention, quieter than a pencil.
          <circle cx="12" cy="12" r="4.5" fill="currentColor" stroke="none" />
        )}
      </svg>
    </span>
  );
}

/** Row geometry shared by code rows, hunk bands and the comment composer:
 *  [edge marker | old№ | new№ ‖ sign | code]. The hairline after the
 *  number gutter separates "where" from "what". */
const ROW_COLUMNS = "3px 34px 34px 22px 1fr";
const GUTTER_WIDTH = 71;
/** Compact geometry for a narrow column (the result card): one number — the
 *  new line's, or the old one's for a removal — and code that wraps instead
 *  of scrolling sideways. [edge marker | № ‖ sign | code]. */
const COMPACT_COLUMNS = "3px 28px 16px 1fr";
const COMPACT_GUTTER_WIDTH = 47;

/** One diff code row, tinted by tone, with the word-level changed span on a
 *  stronger tint. The 3px edge marker says what happened to the line — solid
 *  for added, hatched for removed — and turns accent when the line is
 *  selected for a comment. When the host supports line comments the number
 *  gutter is the click target. */
const DiffCodeRow = memo(function DiffCodeRow({
  block,
  row,
  selected = false,
  onGutterClick,
  compact = false,
}: {
  block: DiffCodeBlock;
  /** Its place among the blocks, for a host that looks for it. */
  row: number;
  selected?: boolean;
  onGutterClick?: (e: React.MouseEvent) => void;
  compact?: boolean;
}) {
  const toneColor = block.tone === "add" ? "var(--diff-add)" : "var(--diff-remove)";
  const bg = block.tone === "add" ? "var(--diff-add-bg)" : block.tone === "del" ? "var(--diff-remove-bg)" : "transparent";
  const hiBg = block.tone === "add" ? "var(--diff-add-word)" : "var(--diff-remove-word)";
  const marker =
    selected ? "var(--accent)"
    : block.tone === "add" ? "var(--diff-add)"
    : block.tone === "del" ? "repeating-linear-gradient(-45deg, var(--diff-remove) 0 2px, transparent 2px 4px)"
    : "transparent";
  const code = block.code || " ";
  const hi = block.hi;
  const gutterTitle = onGutterClick ? "Comment on this line (⇧-click extends the selection)" : undefined;
  const gutterStyle: React.CSSProperties = {
    textAlign: "right",
    paddingRight: 8,
    userSelect: "none",
    fontSize: 11,
    color: "var(--fg-dim)",
    cursor: onGutterClick ? "default" : undefined,
  };
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: compact ? COMPACT_COLUMNS : ROW_COLUMNS,
        minHeight: 20,
        lineHeight: "20px",
        background: bg,
        color: block.tone === "ctx" ? "var(--fg-subtle)" : "var(--fg-strong)",
      }}
    >
      <span aria-hidden style={{ background: marker }} />
      {compact ? (
        <span style={{ ...gutterStyle, paddingRight: 6, borderRight: "var(--hairline)" }} onClick={onGutterClick} title={gutterTitle}>
          {block.newNo ?? block.oldNo ?? ""}
        </span>
      ) : (
        <>
          <span style={gutterStyle} onClick={onGutterClick} title={gutterTitle}>
            {block.oldNo ?? ""}
          </span>
          <span style={{ ...gutterStyle, borderRight: "var(--hairline)" }} onClick={onGutterClick} title={gutterTitle}>
            {block.newNo ?? ""}
          </span>
        </>
      )}
      <span style={{ userSelect: "none", textAlign: "center", color: toneColor }}>
        {block.tone === "add" ? "+" : block.tone === "del" ? "−" : ""}
      </span>
      <span data-diff-row={row} style={compact ? { whiteSpace: "pre-wrap", overflowWrap: "anywhere", paddingRight: 8 } : { whiteSpace: "pre", paddingRight: 16 }}>
        {hi && hi[0] < hi[1] ? (
          <>
            {code.slice(0, hi[0])}
            <span style={{ background: hiBg, borderRadius: 2 }}>{code.slice(hi[0], hi[1])}</span>
            {code.slice(hi[1])}
          </>
        ) : (
          code
        )}
      </span>
    </div>
  );
});

/** The classic five-block diffstat: each side gets its share of five
 *  blocks (rounded down, but never zero when it changed anything), the rest
 *  stay neutral. */
export function diffStatBlocks(additions: number, deletions: number): ("add" | "del" | "none")[] {
  const total = additions + deletions;
  if (total === 0) return Array(5).fill("none");
  let add = additions > 0 ? Math.max(1, Math.floor((additions / total) * 5)) : 0;
  let del = deletions > 0 ? Math.max(1, Math.floor((deletions / total) * 5)) : 0;
  while (add + del > 5) {
    if (add >= del) add--;
    else del--;
  }
  return [...Array(add).fill("add"), ...Array(del).fill("del"), ...Array(5 - add - del).fill("none")];
}

/** +N −N and the five blocks, on one line. */
export function DiffStat({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontFamily: "var(--font-mono)", fontSize: 11.5, flexShrink: 0 }}>
      <span>
        <span style={{ color: "var(--diff-add)" }}>+{additions}</span>{" "}
        <span style={{ color: "var(--diff-remove)" }}>−{deletions}</span>
      </span>
      <span aria-hidden style={{ display: "inline-flex", gap: 2 }}>
        {diffStatBlocks(additions, deletions).map((tone, i) => (
          <span
            key={i}
            style={{
              width: 8, height: 8, borderRadius: 2,
              background: tone === "add" ? "var(--diff-add)" : tone === "del" ? "var(--diff-remove)" : "var(--bg-hover)",
              boxShadow: tone === "none" ? "inset 0 0 0 var(--line-w) var(--border)" : undefined,
            }}
          />
        ))}
      </span>
    </span>
  );
}

/** A row to draw although its file is folded or it lies past `limit`. A new
 *  object each time it is asked for. */
export type DiffReveal = { row: number };

export type FileCount = { status: string; additions: number; deletions: number };

type DiffViewProps = {
  blocks: DiffBlock[];
  /** Blocks rendered before the "show full diff" tail. */
  limit: number;
  /** Optional per-file status + counts for the file header rows. */
  fileCounts?: Map<string, FileCount>;
  imageDiffs?: Map<string, GitImageDiff>;
  /** Enables line comments: gutter click selects, an inline composer sends
   *  the note + its line anchor back to the host for routing to the agent. */
  onLineComment?: (comment: DiffLineComment) => void;
  /** The send button's label — hosts name the actual target
   *  ("Send to claude-code" / "Copy for the agent"). */
  commentActionLabel?: string;
  /** Adds an open-in-editor arrow to each file card's header. */
  onOpenFile?: (path: string) => void;
  /** False when the host already gives the cards their gutter (Git Review's
   *  diff column), so they run to its edges. */
  inset?: boolean;
  /** True when the host already spaces the diff from what sits above it
   *  (a card in the conversation), so the first file card starts flush. */
  flush?: boolean;
  /** A narrow column: one line-number gutter and wrapped code, so the change
   *  stays in view without sideways scrolling. Same tints, markers and word
   *  highlights. */
  compact?: boolean;
  /** The colour behind the cards. When set, each file's header sticks to
   *  the top of the host's scroller as a rounded card top, and this colour
   *  fills its corners so rows scrolling under don't show through. */
  stickyBackdrop?: string;
  reveal?: DiffReveal | null;
};

/** The renderer over parseDiffBlocks output: collapsible file headers, quiet
 *  hunk bands, tinted code rows, and a "show full diff" tail past `limit`.
 *  Collapse/expand state lives here — remount with a `key` to reset it. */
export function DiffView({ blocks, limit, fileCounts, imageDiffs, onLineComment, commentActionLabel, onOpenFile, inset = true, flush = false, compact = false, stickyBackdrop, reveal }: DiffViewProps) {
  const [showFullDiff, setShowFullDiff] = useState(false);
  const sticky = stickyBackdrop != null;
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(new Set());
  // Line-comment selection: block indices, anchor→head (⇧-click moves head).
  const [sel, setSel] = useState<{ anchor: number; head: number } | null>(null);
  const [note, setNote] = useState("");
  const toggleFileCollapsed = (path: string) => {
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };
  useLayoutEffect(() => {
    if (!reveal) return;
    if (reveal.row >= limit) setShowFullDiff(true);
    const path = blocks[reveal.row]?.kind === "file" ? null : fileOfBlock(blocks, reveal.row);
    if (path !== null) setCollapsedFiles(folded => folded.has(path) ? new Set([...folded].filter(other => other !== path)) : folded);
    // Only when asked: folding the file again afterwards stays folded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal]);
  const visible = showFullDiff ? blocks : blocks.slice(0, limit);
  const hidden = blocks.length - visible.length;

  const clearSelection = () => {
    setSel(null);
    setNote("");
  };

  const resizeCommentInput = (textarea: HTMLTextAreaElement) => {
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 96)}px`;
  };

  const gutterClick = (index: number) => (e: React.MouseEvent) => {
    e.preventDefault();
    // ⇧-click extends within the same file; anything else starts fresh.
    if (
      e.shiftKey &&
      sel &&
      fileOfBlock(blocks, sel.anchor) === fileOfBlock(blocks, index)
    ) {
      setSel({ anchor: sel.anchor, head: index });
    } else if (sel && sel.anchor === index && sel.head === index) {
      clearSelection(); // clicking the lone selected line deselects
    } else {
      setSel({ anchor: index, head: index });
    }
  };

  const sendComment = () => {
    if (!sel || !onLineComment) return;
    const comment = commentFromBlocks(blocks, sel.anchor, sel.head, note);
    if (!comment || !comment.text) return;
    onLineComment(comment);
    clearSelection();
  };

  const selFrom = sel ? Math.min(sel.anchor, sel.head) : -1;
  const selTo = sel ? Math.max(sel.anchor, sel.head) : -1;

  // Each file is its own card: a header (mark, path, counts) over its rows.
  // Lines before any `diff --git` (a bare hunk) get a card with no header.
  const cards: { key: number; path: string | null; rows: ReactNode[] }[] = [];
  const rowsOf = (i: number) => {
    if (cards.length === 0) cards.push({ key: i, path: null, rows: [] });
    return cards[cards.length - 1].rows;
  };
  visible.forEach((block, i) => {
    if (block.kind === "file") {
      cards.push({ key: i, path: block.path, rows: [] });
      return;
    }
    const current = cards[cards.length - 1];
    if (current?.path != null && collapsedFiles.has(current.path)) return;
    const rows = rowsOf(i);
    if (block.kind === "hunk") {
      // A card's opening band with no context text (a new file) says nothing.
      if (rows.length === 0 && !block.text) return;
      rows.push(
        <div key={i} style={{ display: "grid", gridTemplateColumns: compact ? COMPACT_COLUMNS : ROW_COLUMNS, minHeight: 20, lineHeight: "20px", color: "var(--fg-dim)", background: "color-mix(in srgb, var(--bg-hover) 70%, transparent)", fontSize: 11 }}>
          <span />
          <span style={{ gridColumn: compact ? "span 1" : "span 2", textAlign: "center", userSelect: "none", letterSpacing: "2px", borderRight: "var(--hairline)" }}>···</span>
          <span />
          <span data-diff-row={i} style={{ whiteSpace: "pre", overflow: "hidden", textOverflow: "ellipsis" }}>{block.text}</span>
        </div>
      );
      return;
    }
    const selected = sel !== null && i >= selFrom && i <= selTo;
    rows.push(
      <DiffCodeRow
        key={i}
        block={block}
        row={i}
        selected={selected}
        onGutterClick={onLineComment ? gutterClick(i) : undefined}
        compact={compact}
      />
    );
    // The composer sits directly under the selection's last row.
    if (sel !== null && i === selTo && onLineComment) {
      rows.push(
        <div
          key="comment-composer"
          style={{
            display: "grid",
            gridTemplateColumns: `${compact ? COMPACT_GUTTER_WIDTH : GUTTER_WIDTH}px minmax(220px, 620px) 1fr`,
            padding: "4px 16px 6px 0",
            fontFamily: "var(--font-ui)",
          }}
        >
          <span aria-hidden="true" />
          <div className="klide-diff-comment-row klide-fade-swap">
            <textarea
              className="klide-diff-comment-input"
              autoFocus
              rows={1}
              value={note}
              onChange={(e) => {
                setNote(e.target.value);
                resizeCommentInput(e.currentTarget);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  sendComment();
                } else if (e.key === "Escape") {
                  clearSelection();
                }
              }}
              placeholder="Leave feedback"
            />
            <button
              type="button"
              onClick={clearSelection}
              className="klide-diff-comment-icon"
              aria-label="Cancel comment"
              title="Cancel"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
            <button
              type="button"
              onClick={sendComment}
              disabled={!note.trim()}
              className="klide-diff-comment-send"
              aria-label={commentActionLabel ?? "Send to agent"}
              title={commentActionLabel ?? "Send to agent"}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="m5 12 14-7-7 14-2-5-5-2Z" />
                <path d="m12 14 7-9" />
              </svg>
            </button>
          </div>
        </div>
      );
    }
  });

  return (
    <div style={{ padding: inset ? "0 16px 8px" : 0, fontFamily: "var(--font-mono)", fontSize: 11.5 }}>
      {cards.map((card, cardIndex) => {
        const counts = card.path != null ? fileCounts?.get(card.path) : undefined;
        const collapsed = card.path != null && collapsedFiles.has(card.path);
        const image = card.path != null ? imageDiffs?.get(card.path) : undefined;
        // The path wears its status colour (amber modified, green new, red
        // deleted) — the same reading as every file list in the app.
        const mark = counts ? gitStatusMark(counts.status) : null;
        return (
          <section
            key={card.key}
            data-diff-path={card.path ?? undefined}
            style={{ marginTop: flush && cardIndex === 0 ? 0 : 12, border: "var(--hairline)", borderRadius: "var(--radius-xl)", background: "var(--bg-elevated)", overflow: sticky ? "visible" : "hidden" }}
          >
            {card.path != null && (
              <div style={sticky ? { position: "sticky", top: 0, zIndex: 1, margin: "-1px -1px 0", background: stickyBackdrop } : undefined}>
              <div
                onClick={() => toggleFileCollapsed(card.path!)}
                title={collapsed ? "Expand file" : "Collapse file"}
                style={{
                  height: 32, display: "flex", alignItems: "center", gap: 8, padding: "0 12px", cursor: "default", userSelect: "none",
                  ...(sticky
                    ? { border: "var(--hairline)", borderRadius: collapsed ? "var(--radius-xl)" : "var(--radius-xl) var(--radius-xl) 0 0", background: "var(--bg-elevated)" }
                    : { borderBottom: collapsed ? "none" : "var(--hairline)" }),
                }}
              >
                <span style={{ display: "inline-flex", flexShrink: 0 }}><FileTypeIcon name={card.path.split("/").pop() ?? card.path} size={14} /></span>
                <span data-diff-row={card.key} title={mark?.title} style={{ color: mark?.color ?? "var(--fg-strong)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {card.path}
                </span>
                <span style={{ flex: 1 }} />
                {counts && !image && (
                  <span style={{ fontSize: 11, flexShrink: 0 }}>
                    <span style={{ color: "var(--diff-add)" }}>+{counts.additions}</span>{" "}
                    <span style={{ color: "var(--diff-remove)" }}>−{counts.deletions}</span>
                  </span>
                )}
                {onOpenFile && mark?.label !== "D" && (
                  <button
                    type="button"
                    className="klide-diff-open"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenFile(card.path!);
                    }}
                    title="Open in editor"
                    aria-label={`Open ${card.path} in editor`}
                  >
                    <OpenInEditorIcon size={13} />
                  </button>
                )}
                <ChevronIcon open={!collapsed} size={11} style={{ color: "var(--fg-dim)", flexShrink: 0 }} />
              </div>
              </div>
            )}
            {image && !collapsed && <ImageDiffView key={card.path} path={card.path!} image={image} />}
            {!image && card.rows.length > 0 && (
              <div className="klide-scroll-slim" style={{ overflowX: "auto", padding: "4px 0", borderRadius: sticky ? "0 0 calc(var(--radius-xl) - 1px) calc(var(--radius-xl) - 1px)" : undefined }}>
                <div style={{ width: compact ? "auto" : "max-content", minWidth: "100%" }}>{card.rows}</div>
              </div>
            )}
          </section>
        );
      })}
      {hidden > 0 && (
        <div style={{ padding: "10px 16px 2px", color: "var(--fg-subtle)", fontFamily: "var(--font-ui)", fontSize: 12 }}>
          {hidden} more lines hidden.{" "}
          <button
            type="button"
            onClick={() => setShowFullDiff(true)}
            style={{ border: "none", background: "transparent", color: "var(--accent-strong)", cursor: "default", font: "inherit", padding: 0 }}
          >
            Show full diff
          </button>
        </div>
      )}
    </div>
  );
}
