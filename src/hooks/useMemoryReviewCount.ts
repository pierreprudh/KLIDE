// How many Foundations notes in this Workspace are waiting for review — the
// number the Library row says out loud ("3 to review").
//
// Every proposal, from an agent or drafted after a run, waits in the one
// Rust-owned inbox, which only a command can list. MemoryPanel polls it every
// 2 s, but only while it is open; the rail is always mounted, so it asks far
// less often and again whenever the window comes back to the front — a
// proposal that lands while you are in another app is counted by the time
// you look.

import { useEffect, useState } from "react";
import { listMemoryProposals, moveLegacyDrafts } from "../memory";

const PROPOSAL_POLL_MS = 20_000;

export function useMemoryReviewCount(workspaceRoot: string | null): number {
  const [proposals, setProposals] = useState(0);

  useEffect(() => {
    setProposals(0);
    if (!workspaceRoot) return;
    let disposed = false;
    const load = () => {
      listMemoryProposals(workspaceRoot)
        .then((items) => { if (!disposed) setProposals(items.length); })
        // A failed read leaves the last count; the Foundations tab reports errors.
        .catch(() => {});
    };
    // Drafts an older Klide kept in browser storage join the inbox first.
    void moveLegacyDrafts().finally(load);
    const timer = setInterval(load, PROPOSAL_POLL_MS);
    window.addEventListener("focus", load);
    return () => {
      disposed = true;
      clearInterval(timer);
      window.removeEventListener("focus", load);
    };
  }, [workspaceRoot]);

  return proposals;
}
