// The card beside a conversation: its place, its width, its edge to drag, and
// the tabs on top. What is in it (the running app, a pull request) is up to the
// pane that draws it, so they open, resize and expand as one thing.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { Z } from "../../zLayers";
import { SETTINGS, useSetting } from "../../settingsStore";
import { alignPreview, glidePreview } from "./previewGlide";
import { designDockWidth } from "./designReview";

/** The narrowest pane that still shows a page, and what the chat keeps. */
const MIN_PANE = 400, MIN_CHAT = 360;

export type PanePlace = {
  /** Hidden but kept mounted, so what was begun in it survives closing. */
  open: boolean;
  /** Distance from the window's right edge — the conversation decides, so the
   *  dock opens beside it rather than over it. */
  right?: number;
  availableWidth?: number;
  /** Hidden under the tab on screen, still alive. */
  behind?: boolean;
  /** The tabs above the card. */
  tabs?: ReactNode;
  expanded?: boolean;
  /** Another conversation's pane gives this one its place, or takes it. */
  swap?: boolean;
  onExpanded?: (expanded: boolean) => void;
  onWidth?: (width: number) => void;
};

export function usePaneFrame({ open, behind, right = 8, availableWidth, expanded: wantsExpanded = false, onWidth }: PanePlace) {
  const [windowWidth, setWindowWidth] = useState(window.innerWidth);
  const [savedWidth, saveWidth] = useSetting(SETTINGS.previewWidth);
  const [dragged, setDragged] = useState<number>();
  const [resizing, setResizing] = useState(false);
  // Leaving, the pane keeps the size it had: the conversation takes its room
  // back at the same time, and would shrink it on the way out.
  const shape = useRef({ availableWidth, expanded: wantsExpanded });
  if (open || behind) shape.current = { availableWidth, expanded: wantsExpanded };
  const { availableWidth: beside, expanded } = shape.current;
  const space = beside || windowWidth;
  const fitWidth = (width: number) => Math.min(windowWidth - right - 8, Math.max(MIN_PANE, Math.min(space - MIN_CHAT, width)));
  const dockWidth = fitWidth(dragged ?? (savedWidth || designDockWidth(space)));
  useEffect(() => {
    let settle = 0;
    const resize = () => {
      setWindowWidth(window.innerWidth); setResizing(true);
      clearTimeout(settle); settle = window.setTimeout(() => setResizing(false), 160);
    };
    window.addEventListener("resize", resize);
    return () => { clearTimeout(settle); window.removeEventListener("resize", resize); };
  }, []);
  useLayoutEffect(() => { onWidth?.(dockWidth); }, [dockWidth, onWidth]);
  useLayoutEffect(alignPreview, [open]);
  return {
    right, beside, expanded, dockWidth, fitWidth, saveWidth, dragged, setDragged,
    width: expanded ? beside || windowWidth - right - 8 : dockWidth,
    dragging: dragged !== undefined,
    /** Its edge follows the pointer or the window: nothing in it should glide. */
    direct: dragged !== undefined || resizing,
  };
}

export function PaneFrame({ pane, label, open, behind, swap, tabs, card, children }: Pick<PanePlace, "open" | "behind" | "swap" | "tabs"> & {
  pane: ReturnType<typeof usePaneFrame>;
  label: string;
  card?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  const { right, beside, expanded, dockWidth, fitWidth, saveWidth, dragged, setDragged } = pane;
  return createPortal(
    <aside className="klide-preview-pane" aria-label={label} inert={!open} aria-hidden={!open}
      data-open={open || behind || undefined} data-behind={behind || undefined} data-swap={swap || undefined} data-under-tabs={beside || expanded ? "" : undefined}
      style={{ right, width: pane.width, zIndex: behind ? Z.dock - 1 : Z.dock }}>
      <div className="klide-preview-tabrow" style={{ width: dockWidth }}>{tabs}</div>
      <div ref={card} className="klide-preview-card">
        <div hidden={expanded} className="klide-preview-grip" role="separator" tabIndex={0} aria-label="Resize preview" aria-orientation="vertical"
          aria-valuenow={dockWidth} aria-valuemin={MIN_PANE} aria-valuemax={fitWidth(Infinity)} title="Drag to resize, double-click to reset"
          onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); setDragged(dockWidth); }}
          onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setDragged(window.innerWidth - right - e.clientX); }}
          onLostPointerCapture={() => { if (dragged !== undefined) saveWidth(dockWidth); setDragged(undefined); }}
          onDoubleClick={() => { glidePreview("width"); saveWidth(0); }}
          onKeyDown={e => {
            const step = { ArrowLeft: 24, ArrowRight: -24 }[e.key];
            if (step) { e.preventDefault(); glidePreview("width"); saveWidth(fitWidth(dockWidth + step)); }
          }} />
        {children}
      </div>
    </aside>,
    document.body,
  );
}
