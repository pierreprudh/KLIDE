import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { SidebarIcon } from "../../icons";
import { PreviewMark, PullRequestMark } from "../design/PreviewHost";

type Props = {
  /** Classic style: how much of the canvas the app preview covers. */
  covered: number;
  /** What the panel holds, by name. Nothing: no button. */
  holds: string[];
  open: boolean;
  onToggle: () => void;
  preview?: { shown: boolean; onOpen: () => void };
  /** The open pull request this conversation worked on, if it has one. */
  pullRequest?: { number: number | null; onOpen: () => void };
};

/** The side panel's one button, in the conversation's corner: the panel folds
 *  into it and drops out of it. The app preview's button and the pull request's
 *  stand beside it. */
export function SidePanelTools({ covered, holds, open, onToggle, preview, pullRequest }: Props) {
  const list = holds.length > 1 ? `${holds.slice(0, -1).join(", ")} and ${holds[holds.length - 1]}` : holds[0];
  return (
    // A press keeps the caret in the message box.
    <div className="klide-side-tools" style={covered ? { marginRight: covered } : undefined} onMouseDown={e => e.preventDefault()}>
      {pullRequest && <PullRequestMark {...pullRequest} />}
      {preview && <PreviewMark shown={preview.shown} onOpen={preview.onOpen} />}
      {holds.length > 0 && (
        <button type="button" className="klide-ws-icon" data-side-panel-toggle aria-expanded={open}
          aria-label={open ? "Close the side panel" : "Open the side panel"} title={`${open ? "Hide" : "Show"} the ${list}`} onClick={onToggle}>
          <SidebarIcon size={17} collapsed={!open} style={{ transform: "scaleX(-1)" }} />
        </button>
      )}
    </div>
  );
}

/** A pop-up leaves when the reader goes elsewhere: a press outside it, Escape,
 *  or the app preview, whose page is a frame and only shows as a lost focus. */
export function usePopUpDismiss(panel: RefObject<HTMLElement | null>, open: boolean, onDismiss: () => void) {
  const dismiss = useRef(onDismiss);
  useLayoutEffect(() => { dismiss.current = onDismiss; });
  useEffect(() => {
    if (!open) return;
    const press = (e: PointerEvent) => {
      const at = e.target;
      if (!(at instanceof Element) || panel.current?.contains(at) || at.closest("[data-side-panel-toggle], [role=dialog], [role=menu], dialog")) return;
      dismiss.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector("dialog[open]")) return;
      e.preventDefault(); e.stopPropagation();
      dismiss.current();
    };
    const blur = () => { if (document.activeElement instanceof HTMLIFrameElement) dismiss.current(); };
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", blur);
    };
  }, [open, panel]);
}
