// How a tab moves, for the Workspace strip and the preview's own row of tabs.
import { useEffect, useLayoutEffect, useRef } from "react";
import { SWITCH_EASE, SWITCH_MS } from "./tabSwitchMotion";

/** How long the pointer rests on a tab before its × shows. */
const CLOSE_AFTER_MS = 700;

/** The × of the tab under the pointer. An attribute rather than state: hovering
 *  along the strip should not render it. */
export function useCloseButton() {
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const hide = (tab: Element) => {
    window.clearTimeout(timer.current);
    tab.removeAttribute("data-close-ready");
  };
  const wait = (tab: Element) => {
    hide(tab);
    timer.current = window.setTimeout(() => tab.setAttribute("data-close-ready", ""), CLOSE_AFTER_MS);
  };
  return { wait, hide };
}

/** Where the current tab sits, in the strip's scrolled content. */
function currentTabBox(strip: HTMLElement): { left: number; right: number } | null {
  const tab = strip.querySelector<HTMLElement>(".klide-ws-current");
  if (!tab) return null;
  const s = strip.getBoundingClientRect();
  const r = tab.getBoundingClientRect();
  return { left: r.left - s.left + strip.scrollLeft, right: r.right - s.left + strip.scrollLeft };
}

/**
 * Switching conversations slides the card's cut-out (`.klide-ws-shape`) from
 * the old tab to the new one, stretching to its width — the titles stay put.
 * A Web Animation on the shape's insets alone: no snapshot, so input is never
 * held, and a quick second switch just starts from wherever it is.
 */
export function useShapeSlide(stripRef: React.RefObject<HTMLElement | null>, currentId: string | null) {
  const last = useRef<{ id: string | null; box: { left: number; right: number } | null }>({ id: null, box: null });
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const box = currentTabBox(strip);
    const prev = last.current;
    last.current = { id: currentId, box };
    if (!box || !prev.box || prev.id === currentId || !prev.id) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const shape = strip.querySelector<HTMLElement>(".klide-ws-current .klide-ws-shape");
    if (!shape?.animate) return;
    const left = prev.box.left - box.left;
    const right = box.right - prev.box.right;
    if (Math.abs(left) < 1 && Math.abs(right) < 1) return;
    shape.animate(
      [
        { left: `${left}px`, right: `${right}px` },
        { left: "0px", right: "0px" },
      ],
      { duration: SWITCH_MS, easing: SWITCH_EASE },
    );
  });
  // Keep the remembered box true as the strip refits or scrolls between switches.
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const remeasure = () => {
      if (last.current.id === currentId) last.current.box = currentTabBox(strip);
    };
    strip.addEventListener("scroll", remeasure, { passive: true });
    window.addEventListener("resize", remeasure);
    return () => {
      strip.removeEventListener("scroll", remeasure);
      window.removeEventListener("resize", remeasure);
    };
  }, [stripRef, currentId]);
}
