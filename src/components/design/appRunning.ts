// Whether a project has an app to show, for the preview's mark in the
// conversation's corner: with nothing running there is nothing to open, and no
// mark. The shortcut, the palette and an agent still open the pane, which
// offers to start the app.
import { useEffect, useReducer, useRef } from "react";
import { designCanvasCandidates, devServerStatus, type DevServerStatus } from "../../ipc/design";
import { portOf } from "./previewTabs";

type Found = { project: string[]; other: string[] } | null;

/** The project's own server, one Klide started for it, or the address this
 *  conversation was given by hand, if something still answers there. */
export function hasApp(found: Found, status: DevServerStatus | null, opened: (string | undefined)[]): boolean {
  if (status?.running || found?.project.length) return true;
  const answering = found?.other.map(portOf) ?? [];
  return opened.some(url => url !== undefined && answering.includes(portOf(url)));
}

/** As last seen, by project: another conversation starts from what is known. */
const seen = new Map<string, boolean>();
const EVERY = 5000, AGAIN = 1000;

/** Looks while `watching`, and at once when `nudge` changes: a run that just
 *  ended may have started the app. */
export function useAppRunning(root: string | null | undefined, watching: boolean, opened: (string | undefined)[], nudge: unknown): boolean {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const addresses = opened.filter(Boolean).join("\n");
  const drawn = useRef(false);
  drawn.current = !!root && seen.get(root) === true;
  useEffect(() => {
    if (!root || !watching) return;
    let over = false, looking = false, missed = false, timer = 0;
    const look = async () => {
      if (looking || document.hidden) return;
      looking = true;
      window.clearTimeout(timer);
      const [found, status] = await Promise.all([designCanvasCandidates(root).catch(() => null), devServerStatus(root).catch(() => null)]);
      looking = false;
      if (over) return;
      const now = hasApp(found, status, addresses.split("\n"));
      // A server that restarts is away for a moment: it has to be missed twice.
      missed = !now && !missed && seen.get(root) === true;
      if (!missed) seen.set(root, now);
      // In a split the other half may have seen it first.
      if (drawn.current !== (seen.get(root) === true)) redraw();
      timer = window.setTimeout(look, missed ? AGAIN : EVERY);
    };
    void look();
    document.addEventListener("visibilitychange", look);
    return () => { over = true; window.clearTimeout(timer); document.removeEventListener("visibilitychange", look); };
  }, [root, watching, addresses, nudge]);
  return drawn.current;
}
