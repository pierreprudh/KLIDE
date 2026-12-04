import { useLayoutEffect, type RefObject } from "react";

/** Marks a scroller `data-more-below` while content sits past its bottom edge.
 *  Rechecked on scroll, on a resize of the scroller or of any of its direct
 *  children (a group folding open), and after every render of the owner. */
export function useFadeWhileMoreBelow(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => {
      const more = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
      if (more) el.dataset.moreBelow = "";
      else delete el.dataset.moreBelow;
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    for (const child of Array.from(el.children)) observer.observe(child);
    el.addEventListener("scroll", check, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", check);
    };
  });
}
