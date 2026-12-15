// The morning toast for klide-bot's night shift. When a project opens — and
// when the window comes back after a long absence — read the repository's
// recaps and, once per recap, say what the night did with an "Open" to the
// Night shift view. Also returns the newest recap's open work in words for the
// Mission Control tab ("2 PRs need fixes"). Projects without GitHub recaps
// can still run scans, so leave their tab unbadged.

import { useEffect, useRef, useState } from "react";
import type { RecapTarget } from "../ipc/deepLink";
import { githubRecaps } from "../ipc/git";
import { lastSeenRecap, markRecapSeen, newestRecap, recapCounts, recapToastText, recapToNotify } from "../nightShift";
import { notify } from "../toast";

/** Back at the window after this long, look again. */
const LONG_ABSENCE_MS = 2 * 60 * 60 * 1000;

export function useNightShiftNotice(workspaceRoot: string | null, onOpen: (target: RecapTarget) => void): string | undefined {
  const [note, setNote] = useState<string | undefined>(undefined);
  const openRef = useRef(onOpen);
  openRef.current = onOpen;

  useEffect(() => {
    setNote(undefined);
    if (!workspaceRoot) return;
    let live = true;
    let lastCheck = 0;
    const check = () => {
      lastCheck = Date.now();
      githubRecaps(workspaceRoot).then(({ repo, recaps }) => {
        if (!live) return;
        const newest = newestRecap(recaps);
        const needFixes = newest ? recapCounts(newest).fail : 0;
        setNote(needFixes === 1 ? "1 PR needs a fix" : needFixes ? `${needFixes} PRs need fixes` : undefined);
        const announce = recapToNotify(recaps, lastSeenRecap(repo), Date.now());
        if (newest) markRecapSeen(repo, newest);
        if (announce) {
          notify(recapToastText(announce), {
            tone: "info",
            duration: 15000,
            action: { label: "Open", run: () => openRef.current({ repo, recap: announce.number }) },
          });
        }
      }).catch(() => {});
    };
    check();
    const onReturn = () => {
      if (document.visibilityState === "visible" && Date.now() - lastCheck > LONG_ABSENCE_MS) check();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      live = false;
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [workspaceRoot]);

  return note;
}
