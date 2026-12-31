// What a pull request looks like in Klide, shared by the Git panel's cards and
// the pull request pane beside a conversation: one badge, one avatar, one
// reading of the checks, one timeline.
import { useMemo, useState, type ReactNode } from "react";
import { mergePrTimeline, prCheckSummary, type PrSignalTone, type PrTimelineEvent } from "../../gitReview";
import type { PullRequest, PullRequestDetails } from "../../ipc/git";
import { GAP } from "../../gap";
import { relativeTimeLong } from "../../time";
import { GithubMarkdown } from "./GithubMarkdown";

const PR_STATUS: Record<PullRequest["badge"], { color: string; label: string }> = {
  open: { color: "var(--success)", label: "Open" },
  merged: { color: "var(--accent-strong)", label: "Merged" },
  closed: { color: "var(--danger)", label: "Closed" },
  draft: { color: "var(--fg-subtle)", label: "Draft" },
};

// Status reads as a quiet colored word, not a pill — chips/dots are off-brand
// here. The colour carries the state; the type stays flat and hairline-clean.
type PRBadgeProps = { badge: PullRequest["badge"] };
export function PRBadge({ badge }: PRBadgeProps) {
  const m = PR_STATUS[badge];
  return (
    <span style={{ color: m.color, fontSize: 11.5, fontWeight: 600, letterSpacing: "-0.01em", whiteSpace: "nowrap" }}>
      {m.label}
    </span>
  );
}

// GitHub logins resolve straight to a profile picture — github.com/<login>.png,
// no API/auth. Falls back to an initial disc if the image 404s.
export function GhAvatar({ login, size = 18 }: { login: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  const ring = { boxShadow: "0 0 0 1.5px var(--bg-elevated)" };
  if (failed) {
    return (
      <span
        title={login}
        style={{
          width: size, height: size, borderRadius: "50%", flexShrink: 0,
          display: "grid", placeItems: "center",
          background: "var(--bg-hover)", color: "var(--fg-subtle)",
          fontSize: Math.max(8, size * 0.5), fontWeight: 600, ...ring,
        }}
      >
        {(login[0] ?? "?").toUpperCase()}
      </span>
    );
  }
  return (
    <img
      src={`https://github.com/${login}.png?size=64`}
      alt={login}
      title={login}
      width={size}
      height={size}
      loading="lazy"
      onError={() => setFailed(true)}
      style={{ width: size, height: size, borderRadius: "50%", objectFit: "cover", flexShrink: 0, ...ring }}
    />
  );
}

function GlyphCommitNode() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="3.5" />
      <path d="M3 12h5.5" /><path d="M15.5 12H21" />
    </svg>
  );
}

// One row of the conversation timeline: a node (avatar / commit glyph) at the
// top of a fixed gutter, with a connector that drops from *below* the node to
// the next row — so the rail visibly stops around each node instead of running
// through it. `last` omits the trailing connector.
const TL_NODE_TOP = 3;
const TL_NODE = 20;
const TL_GAP = 6;
export const TL_ROW_GAP = 14;
function TimelineRow({ node, children, last }: { node: ReactNode; children: ReactNode; last?: boolean }) {
  return (
    <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
      <div style={{ width: 22, flexShrink: 0, position: "relative", alignSelf: "stretch" }}>
        {!last && (
          <span
            aria-hidden
            style={{
              position: "absolute", left: 10, width: 1, background: "var(--border)",
              // Start below this node and stop above the next one, so there's a
              // gap around BOTH ends of the connector, not just the bottom.
              top: TL_NODE_TOP + TL_NODE + TL_GAP,
              bottom: -(TL_ROW_GAP + TL_NODE_TOP - TL_GAP),
            }}
          />
        )}
        <div style={{ position: "absolute", top: TL_NODE_TOP, left: "50%", transform: "translateX(-50%)" }}>{node}</div>
      </div>
      <div style={{ minWidth: 0, flex: 1 }}>{children}</div>
    </div>
  );
}

// A small commit node — sits on the rail like GitHub's commit dots.
function CommitNode() {
  return (
    <span
      style={{
        width: 20, height: 20, borderRadius: "50%", flexShrink: 0,
        display: "grid", placeItems: "center",
        background: "var(--bg-elevated)", border: "var(--hairline)",
        color: "var(--fg-subtle)",
      }}
    >
      <GlyphCommitNode />
    </span>
  );
}

// A flat conversation entry: author and time above the markdown, no nested card.
function TimelineCard({ author, action, at, nowMs, children }: {
  author: string; action: string; at: number; nowMs: number; children: ReactNode;
}) {
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 6, padding: "1px 0 5px" }}>
        <span style={{ fontSize: 12, fontWeight: 650, color: "var(--fg-strong)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{author}</span>
        <span style={{ fontSize: 11.5, color: "var(--fg-subtle)" }}>{action}</span>
        <span style={{ marginLeft: "auto", fontSize: 11, color: "var(--fg-dim)", whiteSpace: "nowrap" }}>{relativeTimeLong(at, nowMs)}</span>
      </div>
      {/* minWidth:0 lets code blocks scroll internally; wrapping catches long
          tokens/URLs so the card never widens past the pane and spills off-screen. */}
      {children && <div style={{ minWidth: 0, padding: 0, fontSize: 12.5, lineHeight: 1.6, color: "var(--fg)", overflowWrap: "anywhere", wordBreak: "break-word" }}>{children}</div>}
    </div>
  );
}

/** What one moment of the conversation shows beside the rail. */
function eventRow(e: PrTimelineEvent, nowMs: number): { node: ReactNode; content: ReactNode } {
  if (e.kind === "commit") return {
    node: <CommitNode />,
    content: (
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, minHeight: 20 }}>
        <span title={e.commit.headline} style={{ flex: 1, minWidth: 0, fontFamily: "var(--font-mono)", fontSize: 11.5, color: "var(--fg-subtle)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {e.commit.headline}
        </span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--fg-dim)", flexShrink: 0 }}>{e.commit.shortHash}</span>
      </div>
    ),
  };
  if (e.kind === "thread") {
    const [first, ...replies] = e.thread.comments;
    const where = e.thread.line ? `${e.thread.path}:${e.thread.line}` : e.thread.path;
    return {
      node: <GhAvatar login={first.author} size={20} />,
      content: (
        <TimelineCard author={first.author} action={e.thread.resolved ? "commented, resolved" : "commented"} at={e.at} nowMs={nowMs}>
          <div title={where} style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--fg-dim)", marginBottom: 4 }}>{where}</div>
          <div style={{ opacity: e.thread.resolved ? 0.6 : 1 }}>
            <GithubMarkdown text={first.body} />
            {replies.map((reply, i) => (
              <div key={i} style={{ marginTop: 8 }}>
                <span style={{ fontSize: 12, fontWeight: 650, color: "var(--fg-strong)" }}>{reply.author}</span>
                <GithubMarkdown text={reply.body} />
              </div>
            ))}
          </div>
        </TimelineCard>
      ),
    };
  }
  const { author, body } = e.kind === "review" ? e.review : e.comment;
  return {
    node: <GhAvatar login={author} size={20} />,
    content: (
      <TimelineCard author={author} action={e.kind === "review" ? REVIEW_ACTION[e.review.state] ?? "reviewed" : "commented"} at={e.at} nowMs={nowMs}>
        {body.trim() ? <GithubMarkdown text={body} /> : null}
      </TimelineCard>
    ),
  };
}
const REVIEW_ACTION: Record<string, string> = {
  APPROVED: "approved", CHANGES_REQUESTED: "asked for changes", COMMENTED: "reviewed", DISMISSED: "reviewed, since dismissed",
};

/** Commits, comments and reviews in the order they happened, on one rail. */
export function PRActivity({ events, nowMs }: { events: PrTimelineEvent[]; nowMs: number }) {
  return <>{events.map((e, i) => {
    const { node, content } = eventRow(e, nowMs);
    return <TimelineRow key={`${e.kind}${i}`} node={node} last={i === events.length - 1}>{content}</TimelineRow>;
  })}</>;
}

// GitHub-style conversation: the opening description, then everything since,
// threaded on a single rail.
export function PRTimeline({ detail, nowMs }: { detail: PullRequestDetails; nowMs: number }) {
  const events = useMemo(() => mergePrTimeline(detail), [detail]);
  const body = detail.body?.trim();
  return (
    <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: TL_ROW_GAP }}>
      {/* Opening = the PR description. */}
      <TimelineRow node={<GhAvatar login={detail.author} size={20} />} last={events.length === 0}>
        <TimelineCard author={detail.author} action="opened" at={detail.createdAtMs} nowMs={nowMs}>
          {body ? <GithubMarkdown text={body} /> : <span style={{ color: "var(--fg-subtle)", fontStyle: "italic" }}>No description</span>}
        </TimelineCard>
      </TimelineRow>
      <PRActivity events={events} nowMs={nowMs} />
    </div>
  );
}

export const readinessColor = (tone: PrSignalTone) => ({
  quiet: "var(--fg-subtle)", attention: "var(--danger)",
  success: "var(--success)", muted: "var(--fg-dim)",
})[tone];

export function PRCheckResult({ checks, showCount = true }: Pick<PullRequest, "checks"> & { showCount?: boolean }) {
  const status = prCheckSummary(checks);
  return (
    <span style={{ display: "inline-flex", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "baseline", columnGap: 8, rowGap: 2 }}>
      {showCount && status.total > 0 && <span title={`${status.passed} of ${status.total} checks passed`} style={{ color: "var(--fg-subtle)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{status.passed}/{status.total}</span>}
      {status.summary.split(GAP).map(label => (
        <span key={label} style={{ color: readinessColor(status.tone), fontWeight: status.tone === "muted" ? 400 : 500, whiteSpace: "nowrap" }}>{label}</span>
      ))}
    </span>
  );
}
