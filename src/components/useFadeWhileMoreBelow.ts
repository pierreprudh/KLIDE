import { useLayoutEffect, type RefObject } from "react";

/** Marks a scroller `data-more-below` while content sits past its bottom edge.
 *  Rechecked on scroll, on a resize of the scroller or of any of its direct
 *  children (a group folding open), and when children come or go.
 *
 *  Set up once, not after every render: reading `scrollHeight` forces a
 *  layout, and the rail re-renders on every conversation switch — that read
 *  was the largest single cost of a tab switch in the Workspace strip. */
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
    // A child added later is watched too; one added or removed changes the
    // height, which the ResizeObserver on `el`'s content does not see alone.
    const children = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) if (node instanceof Element) observer.observe(node);
        for (const node of Array.from(record.removedNodes)) if (node instanceof Element) observer.unobserve(node);
      }
      check();
    });
    children.observe(el, { childList: true });
    el.addEventListener("scroll", check, { passive: true });
    return () => {
      observer.disconnect();
      children.disconnect();
      el.removeEventListener("scroll", check);
    };
  }, [ref]);
}
