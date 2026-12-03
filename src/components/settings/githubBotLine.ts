import type { GithubBotState } from "../../ipc/machines";

/** The quiet line a machine row carries for GitHub as klide-bot, or `null`
 *  when there is nothing to say (switch off, not checked yet). Mirrors the
 *  fact Rust writes in `machines::github_bot_fact`. */
export function githubBotLine(state: GithubBotState | undefined, repo?: string): string | null {
  switch (state) {
    case "ready": return "Opens PRs as klide-bot";
    case "unverified": return "Opens PRs as klide-bot · open a GitHub project to verify";
    case "notInstalled": return `GitHub: klide-bot isn’t installed on ${repo ?? "this repository"}`;
    case "keyMissing": return "GitHub: key missing on the machine";
    case "macKeyMissing": return "GitHub: add the klide-bot key on this Mac";
    case "unavailable": return "GitHub: update the Run host";
    case "error": return "GitHub: klide-bot couldn’t sign in";
    default: return null;
  }
}

/** The App id field: a positive whole number, or `null` when it isn't one. */
export function parseAppId(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,15}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value > 0 ? value : null;
}
