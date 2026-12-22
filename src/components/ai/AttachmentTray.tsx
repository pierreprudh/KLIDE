// The staged-attachment tray — one row of what's riding along on the next
// turn, shared by the AI panel's composer and Focus's start stage so a photo
// looks the same wherever you dropped it.
//
// One card for every kind: a square tile, then the name over its size. The
// tile is what tells kinds apart — a photo (or a staged SVG) is its own
// thumbnail, a document wears its app's mark or its file-type icon. Removal
// is a hover reveal — the tray is a quiet strip until you reach for it.
//
// A sent message shows the same card (`AttachmentCard`, no remove button), so
// a file looks the same before and after it went.
import { useLayoutEffect, useRef, useState } from "react";
import type { AgentAttachment as Attachment } from "../../agent/types";
import { FileTypeIcon } from "../fileMarks";
import { conversationMark } from "../../modelIdentity";
import type { ProviderId } from "../../agent/types";
import { editorPlace, isEditorAttachment, linesLabel } from "../../editorContext";
import { attachmentSize, isPhotoAttachment, markupPreviewUri } from "./attachments";
import { DocumentAppMark, documentApp } from "../../documentAppLogo";
import { eyesName, type Eyes } from "./sight";
import { canOpenStoredAttachment, openStoredAttachment } from "../../attachmentNavigation";

const CARD = 56;
const TILE = 40;
// Faint tints of the text colour laid over whatever the composer's glass is:
// darker on the light themes, lighter on the dark ones, without a token per
// theme. Just enough to lift the card off the box, never a colour of its own.
const CARD_FILL = "color-mix(in srgb, var(--fg-strong) 2.5%, transparent)";
const TILE_FILL = "color-mix(in srgb, var(--fg-strong) 4.5%, transparent)";

export function AttachmentTray({
  attachments,
  onRemove,
  onOpenPhoto,
  padding = "10px 12px 2px",
  eyes = null,
}: {
  attachments: readonly Attachment[];
  onRemove: (index: number) => void;
  /** Click-through on a photo — the composer's lightbox, where there is one. */
  onOpenPhoto?: (dataUri: string) => void;
  padding?: string;
  /** The model that will read the staged photos because the chosen one
   *  cannot (see ./sight.ts): named beside the tiles, behind its maker's
   *  mark, so the person knows who looks before they send. Null when the
   *  chosen model sees for itself. */
  eyes?: Eyes | null;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const measure = () => setHeight(content.getBoundingClientRect().height);
    measure();
    // Measure the inner row so wrapping and subsequent additions animate too.
    // Observing the animated wrapper would feed its own height back into itself.
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);
  const hasPhoto = attachments.some(isPhotoAttachment);
  const note = eyes ? `Described by ${eyesName(eyes)}` : null;
  const mark = eyes ? conversationMark(eyes.model, eyes.provider as ProviderId, 14)?.node : null;
  return (
    <div className="composer-attachment-tray" style={{ height }}>
    <div ref={contentRef} style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: attachments.length ? padding : 0, alignItems: "center" }}>
      {attachments.map((a, i) => (
        <AttachmentTile
          key={`${a.path}-${i}`}
          attachment={a}
          onRemove={() => onRemove(i)}
          onOpenPhoto={onOpenPhoto}
          title={isPhotoAttachment(a) && note ? note : undefined}
        />
      ))}
      {hasPhoto && note && (
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--fg-dim)", letterSpacing: "0.01em", userSelect: "none", textAlign: "left" }}>
          {mark && <span aria-hidden style={{ display: "grid", placeItems: "center", flexShrink: 0 }}>{mark}</span>}
          {note}
        </span>
      )}
    </div>
    </div>
  );
}

/** One attachment as its card, read-only — a sent message's file. The whole
 *  card opens it when it can be opened. */
export function AttachmentCard({ attachment, onOpenPhoto }: { attachment: Attachment; onOpenPhoto?: (uri: string) => void }) {
  return <AttachmentTile attachment={attachment} onOpenPhoto={onOpenPhoto} />;
}

function AttachmentTile({
  attachment,
  onRemove,
  onOpenPhoto,
  title,
}: {
  attachment: Attachment;
  /** Absent on a sent card: nothing to take back, and the card opens. */
  onRemove?: () => void;
  onOpenPhoto?: (uri: string) => void;
  /** Overrides the tile's tooltip — the tray's note on a photo. */
  title?: string;
}) {
  const [hover, setHover] = useState(false);
  const isPhoto = isPhotoAttachment(attachment);
  // An SVG is sent as text but staged as the drawing it is.
  const preview = isPhoto ? (attachment.dataUri as string) : markupPreviewUri(attachment);
  // A kept PDF opens in the document viewer; a picture in the lightbox.
  const stored = attachment.stored;
  const onOpen = preview && onOpenPhoto
    ? () => onOpenPhoto(preview)
    : stored && canOpenStoredAttachment()
      ? () => void openStoredAttachment(stored)
      : undefined;
  // Lines handed over from the editor say which, where a file says its size.
  const place = isEditorAttachment(attachment) ? editorPlace(attachment.path) : null;
  const path = place?.path ?? attachment.path;
  const name = path.split("/").pop() || path;
  const sent = !onRemove;
  // History may hold a document without its text; no size beats "0 B".
  const size = place?.startLine !== undefined
    ? linesLabel({ startLine: place.startLine, endLine: place.endLine ?? place.startLine })
    : attachment.dataUri || attachment.content ? attachmentSize(attachment) : null;
  return (
    <div
      className={sent ? undefined : "composer-attachment-tile"}
      role={sent && onOpen ? "button" : undefined}
      tabIndex={sent && onOpen ? 0 : undefined}
      onClick={sent ? onOpen : undefined}
      onKeyDown={sent && onOpen ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(); } } : undefined}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setHover(true)}
      onBlur={() => setHover(false)}
      title={title ? `${name} — ${title}` : isPhoto ? name : sent && stored ? `Open ${name} — sent as its text` : `${name} — sent as text`}
      style={{
        position: "relative",
        display: "flex",
        alignItems: "center",
        gap: 11,
        height: CARD,
        minWidth: 176,
        // A sent card has no ✕ to make room for, and a sent name is worth reading.
        maxWidth: sent ? 320 : 240,
        padding: `0 ${sent ? 16 : 32}px 0 ${(CARD - TILE) / 2}px`,
        boxSizing: "border-box",
        borderRadius: 16,
        border: "1px solid var(--border)",
        // A step off the composer it sits in, so the card reads as a thing
        // laid on the box, not printed into it.
        background: CARD_FILL,
        flexShrink: 0,
        cursor: sent && onOpen ? "default" : undefined,
        textAlign: "left",
      }}
    >
      <div
        onClick={sent ? undefined : onOpen}
        style={{
          width: TILE,
          height: TILE,
          flexShrink: 0,
          display: "grid",
          placeItems: "center",
          borderRadius: 10,
          overflow: "hidden",
          background: TILE_FILL,
          cursor: onOpen ? (stored ? "default" : "zoom-in") : "default",
        }}
      >
        {preview ? (
          <img
            src={preview}
            alt={name}
            style={{
              width: "100%",
              height: "100%",
              // A drawing is shown whole; a photo fills its tile.
              objectFit: isPhoto ? "cover" : "contain",
              padding: isPhoto ? 0 : 5,
              boxSizing: "border-box",
              display: "block",
            }}
          />
        ) : documentApp(name) ? (
          <span style={{ color: "var(--fg-muted)", display: "grid" }}><DocumentAppMark path={name} size={20} /></span>
        ) : (
          <FileTypeIcon name={name} size={20} />
        )}
      </div>
      <div style={{ minWidth: 0, display: "grid", gap: 2 }}>
        <span
          style={{
            fontSize: 13.5,
            lineHeight: 1.25,
            color: "var(--fg-strong)",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {name}
        </span>
        {size && <span style={{ fontSize: 12, lineHeight: 1.25, color: "var(--fg-subtle)" }}>{size}</span>}
      </div>
      {onRemove && <button
        type="button"
        aria-label={`Remove ${name}`}
        title="Remove"
        onClick={onRemove}
        style={{
          position: "absolute",
          top: 6,
          right: 6,
          width: 22,
          height: 22,
          display: "grid",
          placeItems: "center",
          padding: 0,
          border: "none",
          borderRadius: "50%",
          background: "var(--bg-elevated)",
          // A soft lift and a whisper of a ring — it floats over the card
          // rather than being drawn onto it.
          boxShadow: "var(--shadow-raised), 0 0 0 1px color-mix(in srgb, var(--fg) 10%, transparent)",
          color: "var(--fg-strong)",
          cursor: "default",
          lineHeight: 1,
          opacity: hover ? 1 : 0,
          transform: hover ? "scale(1)" : "scale(0.9)",
          pointerEvents: hover ? "auto" : "none",
          willChange: "opacity, transform",
          // Arrives unhurried and settles; leaves a touch quicker than it came.
          transition: hover
            ? "opacity var(--motion-slow) var(--ease-soft), transform var(--motion-slower) var(--ease-soft)"
            : "opacity var(--motion-med) var(--ease-soft), transform var(--motion-med) var(--ease-soft)",
        }}
      >
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>}
    </div>
  );
}
