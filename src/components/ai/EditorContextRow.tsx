// The line above the composer that says what the chat sees of the editor, and
// the same line on a sent message, where it leads back to the code.
import type { AgentAttachment } from "../../agent/types";
import { coversContext, editorPlace, leaveOutEditorContext, linesLabel, useEditorContext } from "../../editorContext";
import { useEffect } from "react";
import { openWrittenPath } from "../../revealPath";
import { ensureWorkspaceIndex } from "../../workspaceIndex";
import { CloseIcon } from "../../icons";
import { FileTypeIcon } from "../fileMarks";

const nameOf = (path: string) => path.split("/").pop() || path;

export function EditorContextRow({ root, staged }: { root: string | null; staged: readonly AgentAttachment[] }) {
  const context = useEditorContext(root);
  // ⌘L already put these lines in the tray above.
  if (!context || staged.some((a) => coversContext(a, context))) return null;
  const name = nameOf(context.path);
  return (
    <div className="klide-editor-context" title={`Sent with your message: ${context.path}`}>
      <FileTypeIcon name={name} size={13} />
      <span className="klide-editor-context-name">{name}</span>
      <span className="klide-editor-context-lines">{context.selection ? linesLabel(context.selection) : "open file"}</span>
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
      {attachments.map((a, i) => {
        const { path, startLine, endLine } = editorPlace(a.path);
        return (
          <button key={i} type="button" title={`Open ${path}`} onClick={() => void openWrittenPath({ path, line: startLine ?? null, rooted: path.startsWith("/") })}>
            <FileTypeIcon name={nameOf(path)} size={12} />
            {nameOf(path)}
            {startLine !== undefined && <span>{linesLabel({ startLine, endLine: endLine ?? startLine })}</span>}
          </button>
        );
      })}
    </div>
  );
}
