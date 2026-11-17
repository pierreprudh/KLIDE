import { useEffect, useState } from "react";
import { DELEGATE_IDS } from "../delegates";
import { readSubscriptionStatus } from "../ipc/aiProviders";

/** Fired when an install or login may have changed which CLIs exist — the
 * setup modal dispatches it so every picker dimming a missing CLI re-probes
 * without waiting for a window focus. Same shape as the local-model event. */
export const CLIS_CHANGED_EVENT = "klide:clis-changed";

// Only a confirmed missing executable dims a row. Failed probes and a CLI
// that is installed but signed out keep their normal appearance.
export function useMissingDelegateClis(active = true, ids: readonly string[] = DELEGATE_IDS): ReadonlySet<string> {
  const [missing, setMissing] = useState<ReadonlySet<string>>(() => new Set());
  const key = ids.join("\n");
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const refresh = () => {
      void Promise.all(key.split("\n").filter(Boolean).map(async (id) => {
        try {
          return (await readSubscriptionStatus(id)).installed ? null : id;
        } catch {
          return null;
        }
      })).then((results) => {
        if (!cancelled) setMissing(new Set(results.filter((id): id is string => id !== null)));
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener(CLIS_CHANGED_EVENT, refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", refresh);
      window.removeEventListener(CLIS_CHANGED_EVENT, refresh);
    };
  }, [active, key]);
  return missing;
}
