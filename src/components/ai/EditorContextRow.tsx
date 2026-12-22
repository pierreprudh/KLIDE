// What the chat sees of the editor, above the message box: the open file as one
// quiet line, selected lines as a card of code. A sent message shows the same,
// and there each leads back to its place in the editor.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AgentAttachment } from "../../agent/types";
import { coversContext, editorPlace, excerpt, leaveOutEditorContext, linesLabel, selectedText, spendSelection, useEditorContext } from "../../editorContext";
import { openWrittenPath } from "../../revealPath";
import { ensureWorkspaceIndex } from "../../workspaceIndex";
import { CloseIcon } from "../../icons";
import { FileTypeIcon } from "../fileMarks";
import { flyIntoCard } from "./selectionFlight";

const nameOf = (path: string) => path.split("/").pop() || path;

const open = (path: string, line?: number) => void openWrittenPath({ path, line: line ?? null, rooted: path.startsWith("/") });

/** Selected lines: which, and how they start. */
export function CodeCard({ path, startLine, endLine, code, onRemove, onOpen }: {
  path: string;
  startLine: number;
  endLine: number;
  code: string;
  onRemove?: () => void;
  onOpen?: () => void;
}) {
  const name = nameOf(path);
  const shown = excerpt(code);
  const body = (
    <>
      <span className="klide-code-card-head">
        <FileTypeIcon name={name} size={13} />
        <span className="klide-editor-context-name">{name}</span>
        <span className="klide-editor-context-lines">{linesLabel({ startLine, endLine })}</span>
      </span>
      {shown && <code>{shown}</code>}
    </>
  );
  return (
    <div className="klide-code-card">
      {onOpen
        ? <button type="button" className="klide-code-card-body" title={`Open ${path}`} onClick={onOpen}>{body}</button>
        : <div className="klide-code-card-body" title={path}>{body}</div>}
      {onRemove && (
        <button type="button" className="klide-code-card-remove" aria-label={`Remove ${name}`} title="Remove" onClick={onRemove}>
          <CloseIcon size={11} />
        </button>
      )}
    </div>
  );
}

/** A staged or sent selection. */
export function SelectionCard({ attachment, onRemove, opens }: { attachment: AgentAttachment; onRemove?: () => void; opens?: boolean }) {
  const { path, startLine = 1, endLine = startLine } = editorPlace(attachment.path);
  return (
    <CodeCard path={path} startLine={startLine} endLine={endLine} code={selectedText(attachment)}
      onRemove={onRemove} onOpen={opens ? () => open(path, startLine) : undefined} />
  );
}

/** The live line or card. The box grows and shrinks around it. */
export function EditorContextRow({ root, staged }: { root: string | null; staged: readonly AgentAttachment[] }) {
  const context = useEditorContext(root);
  const innerRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const inner = innerRef.current;
    if (!inner) return;
    const measure = () => setHeight(inner.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);
  // ⌘L already put these lines in the tray above.
  const shown = context && !staged.some((a) => coversContext(a, context)) ? context : null;
  const selection = shown?.selection;
  const key = shown && selection ? `${shown.path}:${selection.startLine}-${selection.endLine}:${selection.text}` : null;
  // Each new selection flies in from where it was made.
  const shownRef = useRef(shown);
  shownRef.current = shown;
  useLayoutEffect(() => {
    const card = innerRef.current?.querySelector<HTMLElement>(".klide-code-card");
    const from = key ? shownRef.current?.place?.() : null;
    if (!card || !from || card.getBoundingClientRect().width === 0) return;
    return flyIntoCard(from, card, from.fontSize);
  }, [key]);
  const name = shown ? nameOf(shown.path) : "";
  return (
    <div className="composer-attachment-tray" style={{ height }}>
      <div ref={innerRef} style={{ display: "flow-root" }}>
        {shown && selection ? (
          <div className="klide-code-card-row">
            <CodeCard path={shown.path} startLine={selection.startLine} endLine={selection.endLine}
              code={selection.text} onRemove={spendSelection} />
          </div>
        ) : shown ? (
          <div className="klide-editor-context" title={`Sent with your message: ${shown.path}`}>
            <FileTypeIcon name={name} size={13} />
            <span className="klide-editor-context-name">{name}</span>
            <span className="klide-editor-context-lines">open file</span>
            <button type="button" aria-label={`Leave out ${name}`} title="Leave out" onClick={leaveOutEditorContext}>
              <CloseIcon size={11} />
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function SentEditorContext({ attachments, paddingRight }: { attachments: readonly AgentAttachment[]; paddingRight: number }) {
  // Opening goes through the project's file index.
  const any = attachments.length > 0;
  useEffect(() => { if (any) ensureWorkspaceIndex(); }, [any]);
  if (!any) return null;
  return (
    <div className="klide-editor-context-sent" style={{ paddingRight }}>
      {attachments.map((a, i) => editorPlace(a.path).startLine !== undefined ? <SelectionCard key={i} attachment={a} opens /> : (
        <button key={i} type="button" className="klide-editor-context-file" title={`Open ${a.path}`} onClick={() => open(a.path)}>
          <FileTypeIcon name={nameOf(a.path)} size={12} />
          {nameOf(a.path)}
        </button>
      ))}
    </div>
  );
}
