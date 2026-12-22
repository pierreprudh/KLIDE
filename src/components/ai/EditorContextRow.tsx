// What the chat sees of the editor, above the message box: the open file as one
// quiet line, selected lines as a card of code. A sent message shows the same,
// and there each leads back to its place in the editor.
import { useEffect } from "react";
import type { AgentAttachment } from "../../agent/types";
import { coversContext, editorPlace, excerpt, leaveOutEditorContext, linesLabel, selectedText, spendSelection, useEditorContext } from "../../editorContext";
import { openWrittenPath } from "../../revealPath";
import { ensureWorkspaceIndex } from "../../workspaceIndex";
import { CloseIcon } from "../../icons";
import { FileTypeIcon } from "../fileMarks";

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

export function EditorContextRow({ root, staged }: { root: string | null; staged: readonly AgentAttachment[] }) {
  const context = useEditorContext(root);
  // ⌘L already put these lines in the tray above.
  if (!context || staged.some((a) => coversContext(a, context))) return null;
  if (context.selection) {
    return (
      <div className="klide-code-card-row">
        <CodeCard path={context.path} startLine={context.selection.startLine} endLine={context.selection.endLine}
          code={context.selection.text} onRemove={spendSelection} />
      </div>
    );
  }
  const name = nameOf(context.path);
  return (
    <div className="klide-editor-context" title={`Sent with your message: ${context.path}`}>
      <FileTypeIcon name={name} size={13} />
      <span className="klide-editor-context-name">{name}</span>
      <span className="klide-editor-context-lines">open file</span>
      <button type="button" aria-label={`Leave out ${name}`} title="Leave out" onClick={leaveOutEditorContext}>
        <CloseIcon size={11} />
      </button>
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
