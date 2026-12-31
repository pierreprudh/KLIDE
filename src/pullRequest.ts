// A pull request as a conversation speaks of it: its link, and the turns the
// pull request pane can ask for. The pane reads GitHub itself; an agent gets a
// short task that names the pull request and reads the rest with `gh`, so what
// strangers wrote on GitHub is never pasted into a prompt as if you had said it.
import { createContext } from "react";
import { formatDiffComment, type DiffLineComment } from "./diffComments";
import type { PullRequestDetails } from "./ipc/git";

export type PullRequestRef = { /** "owner/name" */ repo: string; number: number };

const PR_URL = /^https:\/\/(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/;

/** The pull request a GitHub link leads to, whichever of its pages it names. */
export function pullRequestOf(url: string): PullRequestRef | null {
  const found = PR_URL.exec(url);
  const number = Number(found?.[2]);
  return found && number > 0 && number < 2 ** 31 ? { repo: found[1], number } : null;
}

export const pullRequestUrl = (pr: PullRequestRef) => `https://github.com/${pr.repo}/pull/${pr.number}`;

export const samePullRequest = (a: PullRequestRef, b: PullRequestRef) =>
  a.number === b.number && a.repo.toLowerCase() === b.repo.toLowerCase();

/** Opens a pull request beside the conversation around it. Null where there is
 *  no such place, and its links go to the browser like any other. */
export const PullRequestLinks = createContext<((pr: PullRequestRef) => void) | null>(null);

// ── Turns ────────────────────────────────────────────────────────────────────

type Named = PullRequestRef & Pick<PullRequestDetails, "headRef" | "baseRef">;

// Names on GitHub are other people's words: only the plain ones are repeated.
const plain = (name: string) => (/^[\w./-]{1,120}$/.test(name) ? `\`${name}\`` : null);
const where = (pr: Named) =>
  `Work on its own branch${plain(pr.headRef) ? `, ${plain(pr.headRef)}` : ""}. If that is not the branch checked out here, use a separate git worktree and leave this one as it is.`;

/** What keeps a pull request from being merged, as far as an agent can help. */
export type PrTrouble = { conflicts: boolean; review: boolean; failing: string[] };

/** One turn for all of it: three turns would work on the same branch at once. */
export function fixTask(pr: Named, { conflicts, review, failing }: PrTrouble): string {
  const names = failing.map(name => name.replace(/[^\w ./()-]+/g, " ").trim().slice(0, 80)).filter(Boolean);
  const jobs = [
    conflicts && `- It conflicts with ${plain(pr.baseRef) ?? "its base branch"}. Merge the base branch into it and resolve the conflicts so that both changes keep working. Do not rewrite its history.`,
    review && "- Its review is open. Read the reviews and the unresolved comments with `gh`. Fix what is right, and tell me what you disagree with instead of changing it. Do not reply on GitHub.",
    failing.length > 0 && `- Checks fail${names.length ? `: ${names.join(", ")}` : ""}. Read their logs with \`gh\` first, then make the smallest change that fixes the cause.`,
  ].filter(Boolean);
  return `Get ${pullRequestUrl(pr)} ready to merge, without merging it.\n\n${jobs.join("\n")}\n\nRun the checks here if you can, then commit and push. ${where(pr)}`;
}

export function lineCommentTask(pr: Named, comment: DiffLineComment): string {
  return `On ${pullRequestUrl(pr)}:\n\n${formatDiffComment(comment)}\n\n${where(pr)}`;
}
