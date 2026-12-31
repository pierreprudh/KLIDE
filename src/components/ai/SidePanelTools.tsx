import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { SidebarIcon } from "../../icons";
import { PreviewMark } from "../design/PreviewHost";

type Props = {
  /** The conversation these belong to; the shell around it holds the strip. */
  from: RefObject<HTMLElement | null>;
  /** One half of a split: the buttons stay in that half's corner. */
  inCanvas: boolean;
  /** Classic style: how much of the canvas the app preview covers. */
  besidePreview: number;
  /** What the panel holds, by name. Nothing: no button. */
  holds: string[];
  open: boolean;
  onToggle: () => void;
  preview?: { shown: boolean; onOpen: () => void };
};

/** The side panel's one button, level with the tabs above the conversation:
 *  the panel folds into it and drops out of it, and the text never moves for
 *  it. The app preview's own button stands beside it. */
export function SidePanelTools({ from, inCanvas, besidePreview, holds, open, onToggle, preview }: Props) {
  const [shell, setShell] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => { setShell(from.current?.closest<HTMLElement>(".klide-focus-shell") ?? null); }, [from]);
  const count = Number(holds.length > 0) + Number(!!preview?.shown);
  // The tabs end where the buttons start.
  useLayoutEffect(() => {
    if (!shell || inCanvas || !count) return;
    shell.style.setProperty("--side-tools", `${count * 30 + 6}px`);
    return () => { shell.style.removeProperty("--side-tools"); };
  }, [shell, inCanvas, count]);
  const list = holds.length > 1 ? `${holds.slice(0, -1).join(", ")} and ${holds[holds.length - 1]}` : holds[0];
  const tools = (
    <div className="klide-side-tools" data-in-canvas={inCanvas || undefined} style={besidePreview ? { marginRight: besidePreview } : undefined}>
      {preview && <PreviewMark shown={preview.shown} onOpen={preview.onOpen} />}
      {holds.length > 0 && (
        <button type="button" className="klide-ws-icon" data-side-panel-toggle aria-expanded={open}
          aria-label={open ? "Close the side panel" : "Open the side panel"} title={`${open ? "Hide" : "Show"} the ${list}`} onClick={onToggle}>
          <SidebarIcon size={17} collapsed={!open} style={{ transform: "scaleX(-1)" }} />
        </button>
      )}
    </div>
  );
  return inCanvas || !shell ? tools : createPortal(tools, shell);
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
