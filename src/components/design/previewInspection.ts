// Where an agent's request to look at the app, or act in it, meets the pane
// that shows it. One pane answers for a conversation: the tab on screen.
import { previewReply, type PreviewInspection } from "../../ipc/design";

export type Inspection = PreviewInspection & { runId: string };
type Receiver = (request: Inspection) => void;
const panes = new Map<string, Receiver>();

/** `conversation` is the preview session's key: `JSON.stringify([root, id])`. */
export function registerInspection(conversation: string, receive: Receiver) {
  panes.set(conversation, receive);
  return () => { if (panes.get(conversation) === receive) panes.delete(conversation); };
}

export function answerInspection({ runId, requestId }: Inspection, answer: object) {
  // Rust forgets a request once it is answered, stopped or too late.
  void previewReply(runId, requestId, answer).catch(() => {});
}

export async function inspectPreview(runId: string, request: PreviewInspection) {
  const conversation = JSON.stringify([request.workspaceRoot, runId]);
  // `preview_open` right before this may still be mounting the pane.
  for (let attempt = 0; attempt < 30; attempt++) {
    const receive = panes.get(conversation);
    if (receive) return receive({ ...request, runId });
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  answerInspection({ ...request, runId }, { error: "The app preview is not open. Call preview_open first." });
}
