import type { BotMention } from "../ipc/klideBot";
import { mentionAsk } from "./klideBotLook";

/** Who did what, as one phrase: "klide-bot replied", "@pierre asked". */
export function botActivityLabel(m: Pick<BotMention, "kind" | "verdict" | "author">): string {
  if (m.kind === "review_request") return "Review requested";
  if (m.kind === "review") return m.verdict === "pass" ? "Review passed" : m.verdict === "fail" ? "Review found issues" : "Review didn't finish";
  return m.kind === "reply" ? "klide-bot replied" : `@${m.author} asked`;
}

/** The one line a row shows under its label — never a dump of the comment. */
export function botActivitySummary(m: Pick<BotMention, "kind" | "body" | "verdict" | "author">): string {
  if (!m.kind || m.kind === "mention") return clip(mentionAsk(m.body), 140) || "Mentioned @klide-bot";
  if (m.kind === "review_request") {
    const options = m.body.trim().replace(/^\/review\s*/, "");
    return clip(options ? `by @${m.author} · ${options}` : `by @${m.author}`, 140);
  }
  if (m.kind === "review") return reviewSummary(m.body, m.verdict);
  return headline(m.body) || "Open the reply on GitHub.";
}

/** A review in counts: "2 blocking, 1 note" — the findings live on GitHub. */
function reviewSummary(body: string, verdict?: string | null): string {
  const counts = { blocking: 0, notes: 0 };
  let section: keyof typeof counts | null = null;
  for (const line of body.split("\n")) {
    const heading = /^#{2,4}\s+(.*)$/.exec(line.trim());
    if (heading) {
      const h = heading[1].toLowerCase();
      section = h.startsWith("non-blocking") || h.startsWith("notes") || h.startsWith("nit") ? "notes" : h.startsWith("blocking") ? "blocking" : null;
    } else if (section && /^\s*[-*]\s+\S/.test(line) && !/^\s{2,}/.test(line)) counts[section]++;
  }
  const parts = [
    counts.blocking ? `${counts.blocking} blocking` : "",
    counts.notes ? `${counts.notes} ${counts.notes === 1 ? "note" : "notes"}` : "",
  ].filter(Boolean);
  if (parts.length) return parts.join(", ");
  if (verdict === "pass") return "No findings";
  return headline(body) || "Open the review on GitHub.";
}

/** A comment's lead sentence as plain text: its first paragraph (an intro
 *  ending in ':' takes the next one), nothing under <details>, no markup,
 *  list numbers or (path:line) references. Mirrors bot_mentions::headline. */
export function headline(markdown: string): string {
  const top = markdown.split("<details")[0]
    .replace(/<!--[^]*?-->[^\n]*\n?/g, "").replace(/<sub>[^]*?<\/sub>/g, "");
  const paras = top.split(/\n\s*\n/).map(plain).filter(p => p && !/^Review ·/.test(p) && !/^VERDICT:/i.test(p));
  let lead = "";
  for (const p of paras) {
    lead = lead ? `${lead} ${p}` : p;
    if (!lead.endsWith(":")) break;
  }
  lead = lead.replace(/\s*\(([^()]*)\)/g, (all, inner: string) => /\/|\.\w+:\d/.test(inner) ? "" : all)
    .replace(/^(?:Answer|Short answer|TL;DR|Summary|I'm stuck):\s*/i, "").replace(/\s+([.,])/g, "$1").trim();
  const end = [". ", "? ", "! "].map(p => lead.indexOf(p, 20)).filter(i => i >= 0);
  return clip(end.length ? lead.slice(0, Math.min(...end) + 1) : lead, 140);
}

function plain(paragraph: string): string {
  return paragraph.split("\n").map(l => l.trim())
    .filter(l => l && !l.startsWith("```") && !/^[-*_=|: ]+$/.test(l))
    .map(l => l.replace(/^#+\s*/, "").replace(/^>\s*/, "").replace(/^[-*+]\s+/, "").replace(/^\d+[.)]\s+/, ""))
    .join(" ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s.,;:—-]+$/, "")}…`;
}

export type BotActivityFilter = "all" | "mentions" | "reviews";

export function activityMatchesFilter(m: BotMention, filter: BotActivityFilter): boolean {
  if (filter === "all") return true;
  const review = m.kind === "review" || m.kind === "review_request";
  return filter === "reviews" ? review : !review;
}

export type BotActivityThread = { key: string; prNumber: number; events: BotMention[] };

/** GitHub comments do not carry reply-to IDs. Keep each PR's conversation
 * together, retaining the timestamps rather than inventing request/reply pairs. */
export function botActivityThreads(items: BotMention[], filter: BotActivityFilter): BotActivityThread[] {
  const threads = new Map<string, BotActivityThread>();
  const events = [...items].filter(m => activityMatchesFilter(m, filter))
    .sort((a, b) => b.at - a.at || b.commentId - a.commentId);
  for (const event of events) {
    const key = `${event.repo}#${event.prNumber}`;
    const thread = threads.get(key);
    if (thread) thread.events.push(event);
    else threads.set(key, { key, prNumber: event.prNumber, events: [event] });
  }
  return [...threads.values()];
}
