// A Remote machine's change text → what DiffView draws. The host sends one
// git patch (tracked edits against the conversation's base, then each new
// file as a `--no-index` diff) with bracketed notes for what it left out.
import { parseDiffBlocks, type DiffBlock, type FileCount } from "../diffView";

export type RemotePatch = { blocks: DiffBlock[]; counts: Map<string, FileCount>; notes: string[] };

const NOTE = /^\[.*\]$/;

export function parseRemotePatch(diff: string): RemotePatch {
  const lines: string[] = [];
  const notes: string[] = [];
  const counts = new Map<string, FileCount>();
  let current: FileCount | null = null;
  let inHunk = false;
  for (const line of diff.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("diff --git")) {
      const path = line.match(/ b\/(.+)$/)?.[1] ?? line.slice("diff --git ".length);
      current = counts.get(path) ?? { status: "M", additions: 0, deletions: 0 };
      counts.set(path, current);
      inHunk = false;
      lines.push(line);
      continue;
    }
    // Notes sit between files, never inside a hunk's code.
    if (!inHunk && NOTE.test(line.trim())) { notes.push(line.trim().slice(1, -1)); continue; }
    if (!current) { if (line.trim()) lines.push(line); continue; }
    if (line.startsWith("new file mode")) current.status = "A";
    else if (line.startsWith("deleted file mode")) current.status = "D";
    else if (line.startsWith("rename from")) current.status = "R";
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith("+")) current.additions++;
    else if (inHunk && line.startsWith("-")) current.deletions++;
    else if (inHunk && line === "") { inHunk = false; continue; }
    if (line.startsWith("\\")) continue;
    lines.push(line);
  }
  return { blocks: lines.length ? parseDiffBlocks(lines) : [], counts, notes };
}
