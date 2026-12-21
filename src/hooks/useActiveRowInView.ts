import { useLayoutEffect, useRef } from "react";

/** Keeps a list's selected row in view as the keyboard moves the selection.
 *  Returns the ref each row registers itself with. */
export function useActiveRowInView(activeKey: string | null) {
  const rows = useRef(new Map<string, HTMLElement>());
  useLayoutEffect(() => {
    if (activeKey) rows.current.get(activeKey)?.scrollIntoView({ block: "nearest" });
  }, [activeKey]);
  return (key: string) => (el: HTMLElement | null) => {
    if (el) rows.current.set(key, el);
    else rows.current.delete(key);
  };
}
