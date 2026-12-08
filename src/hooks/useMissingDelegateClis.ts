import { useCallback, useEffect, useState } from "react";
import { DELEGATE_IDS } from "../delegates";
import { readSubscriptionStatus } from "../ipc/aiProviders";

// Only a confirmed missing executable dims a row. Failed probes and a CLI
// that is installed but signed out keep their normal appearance.
export function useMissingDelegateClis(active = true, ids: readonly string[] = DELEGATE_IDS): ReadonlySet<string> {
  return useMissingDelegates(active, ids).missing;
}

// The same probe, plus which of the missing CLIs Klide can install itself
// (Rust has its official installer) — a picker row then opens the install
// window instead of only dimming. `refresh` re-probes after that window closes.
export function useMissingDelegates(
  active = true,
  ids: readonly string[] = DELEGATE_IDS,
): { missing: ReadonlySet<string>; installable: ReadonlySet<string>; refresh: () => void } {
  const [state, setState] = useState<{ missing: ReadonlySet<string>; installable: ReadonlySet<string> }>(
    () => ({ missing: new Set(), installable: new Set() }),
  );
  const key = ids.join("\n");
  const refresh = useCallback(() => {
    void Promise.all(key.split("\n").filter(Boolean).map(async (id) => {
      try {
        const status = await readSubscriptionStatus(id);
        return status.installed ? null : { id, installable: !!status.installable };
      } catch {
        return null;
      }
    })).then((results) => {
      const found = results.filter((r): r is { id: string; installable: boolean } => r !== null);
      setState({
        missing: new Set(found.map((r) => r.id)),
        installable: new Set(found.filter((r) => r.installable).map((r) => r.id)),
      });
    });
  }, [key]);
  useEffect(() => {
    if (!active) return;
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [active, refresh]);
  return { ...state, refresh };
}

// The other half of the same probe: the CLI is installed but not signed in.
// Those rows stay selectable-looking — the fix is one click away (the login
// modal), so they get a "Log in" hint rather than the dimmed treatment.
export function useSignedOutDelegates(
  active = true,
  ids: readonly string[] = DELEGATE_IDS,
): { signedOut: ReadonlySet<string>; refresh: () => void } {
  const [signedOut, setSignedOut] = useState<ReadonlySet<string>>(() => new Set());
  const key = ids.join("\n");
  const refresh = useCallback(() => {
    void Promise.all(key.split("\n").filter(Boolean).map(async (id) => {
      try {
        const status = await readSubscriptionStatus(id);
        return status.installed && !status.connected ? id : null;
      } catch {
        return null;
      }
    })).then((results) => {
      setSignedOut(new Set(results.filter((id): id is string => id !== null)));
    });
  }, [key]);
  useEffect(() => {
    if (!active) return;
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [active, refresh]);
  return { signedOut, refresh };
}
