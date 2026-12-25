// MISSION BRANCH ACTIONS — bring an isolated Mission's accepted work into the
// checkout.
//
// Each attempt of a Mission in a Git project works in its own worktree, and an
// accepted one fast-forwards the Mission branch (Rust `missions/isolation.rs`).
// The checkout is never written to on its own: this row is where the operator
// merges. The comparison against the current branch controls which merge and
// diff actions are available.

import { useEffect, useMemo, useState } from "react";
import { gitBranchDiff, gitWorktreeMerge, type GitBranchDiff } from "../../ipc/git";
import { refreshGitStatus } from "../../gitStatus";
import { pushToast } from "../../toast";
import { errMessage } from "../../errors";
import { confirmAction } from "../../confirmAction";
import { openGitRepository } from "../../gitNavigation";
import { DiffView, parseDiffBlocks } from "../diffView";
import "./missionReportCard.css";

export function MissionBranchActions({ workspaceRoot, branch, refreshKey }: { workspaceRoot: string; branch: string; refreshKey: number }) {
  const [diff, setDiff] = useState<GitBranchDiff | null>(null);
  const [busy, setBusy] = useState(false);
  const [merged, setMerged] = useState(0);
  const [showDiff, setShowDiff] = useState(false);
  const blocks = useMemo(() => showDiff && diff ? parseDiffBlocks(diff.diff.split("\n")) : [], [showDiff, diff]);

  useEffect(() => {
    let live = true;
    gitBranchDiff(workspaceRoot, branch)
      .then((next) => { if (live) setDiff(next.files.length > 0 ? next : null); })
      .catch(() => { if (live) setDiff(null); });
    return () => { live = false; };
  }, [workspaceRoot, branch, refreshKey, merged]);

  const merge = async () => {
    if (!diff || !(await confirmAction("The attempt's commits join that branch.", { title: `Merge ${branch} into ${diff.baseBranch}?`, action: "Merge" }))) return;
    setBusy(true);
    try {
      pushToast(await gitWorktreeMerge(workspaceRoot, branch), { tone: "success" });
      await refreshGitStatus(workspaceRoot);
      setShowDiff(false);
      setMerged((n) => n + 1);
    } catch (e) {
      pushToast(errMessage(e), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="klide-mission-branch">
      <div className="klide-mission-branch-actions">
        <code title={branch}>{branch}</code>
        <div>
          {diff && <button type="button" className="klide-mission-text-action" disabled={busy} onClick={() => void merge()}>
            Merge into {diff.baseBranch}
          </button>}
          <button type="button" className="klide-mission-text-action" onClick={() => openGitRepository(workspaceRoot)}>Open GitHub panel</button>
          {diff && <button type="button" className="klide-mission-text-action" aria-expanded={showDiff} onClick={() => setShowDiff(!showDiff)}>
            {showDiff ? "Hide diff" : "View diff"}
          </button>}
        </div>
      </div>
      {showDiff && diff && <div className="klide-mission-branch-diff" aria-label="Mission branch diff">
        {blocks.length ? <DiffView blocks={blocks} limit={500} compact /> : <p>No text diff available.</p>}
      </div>}
    </div>
  );
}
