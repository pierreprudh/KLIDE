import { useEffect, useRef } from "react";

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
