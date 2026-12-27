// A changed file's git status → the one letter, colour and word Klide shows.
// One home, for every surface — in the same spirit as `runPresentation.ts`.
//
// This vocabulary used to exist twice: `gitLabel` + `gitDecorationForLabel` in
// `components/Sidebar.tsx` (the Explorer tree's decoration) and
// `statusLabel` + `statusColor` in `components/GitReview.tsx` (the changed-file
// list). The letter tables were a character-for-character copy, and the colour
// tables had already drifted: an untracked file was `--success` in the Explorer
// and `--accent` in Git Review. In the sage themes those two tokens hold the
// same value, so the split was invisible there and only showed up in a theme
// that separates them (the VS Code theme paints `--accent` blue) — the same
// file reading green in one surface and blue in the other.
//
// The Explorer's table won, because green-for-new matches every other editor:
//
//   M  Modified   --warning
//   A  Added      --success
//   U  Untracked  --success   (a new file, so the same colour as Added)
//   D  Deleted    --danger
//   R  Renamed    --accent    (no semantic token for "renamed"; the letter
//                              carries the meaning, the token keeps it
//                              theme-aware and distinct from D/M)

import type { GitFile } from "./gitTypes";

export type GitStatusMark = {
  /** The single letter a row shows in its status column. */
  label: string;
  /** A theme token, never a literal colour. */
  color: string;
  /** The word behind the letter — tooltips and screen readers. */
  title: string;
};

/**
 * The letter for a porcelain status code (`" M"`, `"??"`, `"MM"`, …), or null
 * when git reported something this vocabulary doesn't name.
 */
export function gitStatusLetter(status: string): string | null {
  if (status === "??") return "U";
  if (status.includes("M")) return "M";
  if (status.includes("A")) return "A";
  if (status.includes("D")) return "D";
  if (status.includes("R")) return "R";
  return null;
}

/**
 * The mark for a letter this vocabulary names, or null. Callers that already
 * hold a letter use this — the Explorer infers `"U"` for a file sitting under
 * an untracked folder, where git reports the folder, not the file.
 */
export function gitStatusMarkForLetter(label: string): GitStatusMark | null {
  if (label === "M") return { label, color: "var(--warning)", title: "Modified" };
  if (label === "A") return { label, color: "var(--success)", title: "Added" };
  if (label === "U") return { label, color: "var(--success)", title: "Untracked" };
  if (label === "D") return { label, color: "var(--danger)", title: "Deleted" };
  if (label === "R") return { label, color: "var(--accent)", title: "Renamed" };
  return null;
}

/** The mark for a porcelain status code, or null when there's nothing to show. */
export function gitStatusMark(status: string): GitStatusMark | null {
  const letter = gitStatusLetter(status);
  return letter ? gitStatusMarkForLetter(letter) : null;
}

/**
 * The placeholder a fixed-width status column falls back to, so a row keeps
 * its columns when git reports a code this vocabulary doesn't name. The
 * Explorer renders nothing instead; a list *of changes* still needs a glyph.
 */
export const UNNAMED_GIT_STATUS: GitStatusMark = {
  label: "-",
  color: "var(--fg-subtle)",
  title: "Changed",
};

/**
 * The mark of every row of a file tree, from one pass over the changed files:
 * a tree asks for thousands of rows, and looking through the list for each one
 * cost more than drawing them.
 *
 * Paths are git's, relative to the root. A file wears its own status, or `U`
 * under an untracked folder (git reports the folder, not what is in it). A
 * folder wears its own, or that of the first changed file beneath it.
 */
export function gitTreeMarks(files: readonly GitFile[]): (path: string, isDirectory: boolean) => GitStatusMark | null {
  const own = new Map<string, string>();
  const beneath = new Map<string, string>();
  const untracked = new Set<string>();
  for (const { path, status } of files) {
    const name = path.replace(/\/$/, "");
    if (!own.has(name)) own.set(name, status);
    if (status === "??" && path.endsWith("/")) untracked.add(name);
    for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) {
      const folder = path.slice(0, at);
      if (!beneath.has(folder)) beneath.set(folder, status);
    }
  }
  return (path, isDirectory) => {
    const status = own.get(path) ?? (isDirectory ? beneath.get(path) : undefined);
    if (status !== undefined) return gitStatusMark(status);
    if (isDirectory || untracked.size === 0) return null;
    for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
      if (untracked.has(path.slice(0, at))) return gitStatusMarkForLetter("U");
    }
    return null;
  };
}
