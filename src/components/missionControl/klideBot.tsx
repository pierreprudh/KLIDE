// Mission Control › Scheduled — klide-bot, a Triggers row beside Watch CI.
// The bots live in GitHub Actions (klide-bot.yml answers @klide-bot,
// review.yml reviews each PR), both on Klide's own agent (`klide run`). What
// they run on is two repository variables; this pane reads and sets them.

import { useEffect, useId, useRef, useState } from "react";
import { klideBotNotifyGet, klideBotNotifySet, klideBotSetModel, klideBotSettings, splitBotModel, type BotKind, type BotNotify, type BotSettings } from "../../ipc/klideBot";
import { listProviderModels } from "../../ipc/aiProviders";
import { providerName } from "../../agent/providers";
import { providerDefaultModel } from "../../agent/providerCatalog";
import type { ProviderId } from "../../agent/types";
import { ModelPicker } from "../ai/ModelPicker";
import { InlineMenu } from "../InlineMenu";
import { KlideMark, ProviderLogo } from "../ai/icons";
import { Toggle } from "../settings/controls";
import { openExternal } from "../../externalLink";
import { errMessage } from "../../errors";
import { useBotMentions } from "../../hooks/useBotMentions";
import { relativeTime } from "../../time";
import { activityMatchesFilter, botActivityLabel, botActivitySummary, botActivityThreads, type BotActivityFilter } from "../../agent/botActivity";
import type { BotMention } from "../../ipc/klideBot";
import { canLookIntoMention, lookIntoMention } from "../../klideBotNavigation";
import { notify } from "../../toast";
import { AskIcon, BellIcon, ChevronIcon, ReviewIcon } from "../../icons";
import type { ReactNode } from "react";
import { GAP } from "../../gap";

/** The list selection that means "klide-bot", never a schedule id. */
export const KLIDE_BOT_ID = "__klide-bot__";

export type KlideBot = ReturnType<typeof useKlideBot>;

export function useKlideBot(workspaceRoot: string | null, active = false) {
  const mentions = useBotMentions(workspaceRoot, active);
  const [settings, setSettings] = useState<BotSettings | null>(null);
  const [busy, setBusy] = useState<BotKind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notify, setNotifyState] = useState<BotNotify | null>(null);
  useEffect(() => {
    setSettings(null); setError(null); setNotifyState(null);
    if (!workspaceRoot) return;
    let live = true;
    klideBotSettings(workspaceRoot).then(s => { if (live) setSettings(s); }).catch(e => { if (live) setError(errMessage(e)); });
    klideBotNotifyGet(workspaceRoot).then(n => { if (live) setNotifyState(n); }).catch(() => {});
    return () => { live = false; };
  }, [workspaceRoot]);
  async function setNotify(enabled: boolean) {
    if (!workspaceRoot) return;
    try { setNotifyState(await klideBotNotifySet(workspaceRoot, enabled)); }
    catch (e) { setError(errMessage(e)); }
  }
  async function set(bot: BotKind, model: string | null) {
    if (!workspaceRoot || busy) return;
    setBusy(bot); setError(null);
    try { setSettings(await klideBotSetModel(workspaceRoot, bot, model)); }
    catch (e) { setError(errMessage(e)); }
    finally { setBusy(null); }
  }
  return { settings, busy, error, set, mentions, notify, setNotify };
}

function botStatus(bot: KlideBot): string {
  const s = bot.settings;
  if (!s) return bot.error ? "Unavailable" : "…";
  const on = [s.answerModel, s.reviewModel].filter(Boolean).length;
  return on === 0 ? "Off" : s.keyedProviders.length === 0 ? "Needs a key" : "On GitHub";
}

export function KlideBotListRow({ bot, current, onSelect }: { bot: KlideBot; current: boolean; onSelect: () => void }) {
  return <button type="button" className="scheduled-list-row" aria-current={current ? "page" : undefined} onClick={onSelect}>
    <span className="klide-bot-mark" aria-hidden="true"><KlideMark size={16} /></span>
    <span className="scheduled-list-row-top"><strong>klide-bot</strong><span data-failed={botStatus(bot) === "Needs a key" || undefined}>{botStatus(bot)}</span></span>
    <span className="scheduled-list-row-meta">{bot.settings?.repo ?? "GitHub"}</span>
  </button>;
}

/** One bot: on/off, then the Provider and model its workflow runs. */
function BotRow({ bot, kind, icon, title, caption, installed, value }: {
  bot: KlideBot; kind: BotKind; icon: ReactNode; title: string; caption: string; installed: boolean; value: string | null;
}) {
  const keyed = bot.settings?.keyedProviders ?? [];
  const parsed = splitBotModel(value);
  const provider = parsed?.provider ?? keyed[0] ?? "openrouter";
  const [models, setModels] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    setModels([]);
    void listProviderModels(provider as ProviderId).then(list => { if (live) setModels(list); }).catch(() => {});
    return () => { live = false; };
  }, [provider]);
  const busy = bot.busy !== null;
  const turnOn = () => {
    const p = keyed[0] ?? "openrouter";
    void bot.set(kind, `${p}/${providerDefaultModel(p) ?? ""}`);
  };
  return <section className="klide-bot-row" aria-label={title}>
    <span className="klide-bot-row-icon" aria-hidden="true">{icon}</span>
    <div className="klide-bot-row-head">
      <div><strong>{title}</strong><span>{installed ? caption : "Its workflow isn't in this project's main branch yet."}</span></div>
      <span aria-busy={bot.busy === kind}><Toggle checked={!!value} label={title}
        onChange={on => { if (busy) return; if (!on) void bot.set(kind, null); else if (installed && keyed.length) turnOn(); }} /></span>
    </div>
    {value && <div className="ci-watch-agent" role="group" aria-label={`${title} model`}>
      <InlineMenu
        label="Provider"
        display={providerName(provider as ProviderId)}
        leading={<ProviderLogo id={provider as ProviderId} size={13} />}
        options={keyed.map(p => ({ value: p, label: providerName(p as ProviderId), icon: <ProviderLogo id={p as ProviderId} size={13} /> }))}
        selected={provider}
        onSelect={v => { if (!busy && typeof v === "string" && v !== provider) void bot.set(kind, `${v}/${providerDefaultModel(v) ?? ""}`); }}
      />
      <ModelPicker provider={provider as ProviderId} model={parsed?.model ?? ""} availableModels={models}
        onChange={m => { if (!busy && m !== parsed?.model) void bot.set(kind, `${provider}/${m}`); }} direction="down" disabled={busy} />
    </div>}
  </section>;
}

/** The last 30 days in three numbers, read from the activity already loaded. */
function botTotals(items: BotMention[]) {
  const reviews = items.filter(m => m.kind === "review");
  return {
    answers: items.filter(m => m.kind === "reply").length,
    reviews: reviews.length,
    issues: reviews.filter(m => m.verdict === "fail").length,
  };
}

export function KlideBotDetail({ bot }: { bot: KlideBot }) {
  const s = bot.settings;
  const totals = botTotals(bot.mentions.items);
  const status = botStatus(bot);
  return <>
    <div className="scheduled-detail-heading"><h2>klide-bot on GitHub</h2></div>
    <div className="scheduled-detail-scroll klide-scroll-slim klide-bot-detail">
      <header className="klide-bot-hero">
        <span className="klide-bot-hero-mark" aria-hidden="true"><KlideMark size={30} /></span>
        <div className="klide-bot-hero-text">
          <strong>klide-bot</strong>
          <span>{s ? `${s.repo}${GAP}posts as ${s.appIdentity ? "klide-bot[bot]" : "GitHub Actions"}` : "GitHub"}</span>
        </div>
        <span className="klide-bot-hero-status" data-failed={status === "Needs a key" || undefined}>{status}</span>
      </header>
      {s ? <>
        <dl className="klide-bot-totals" aria-label="Last 30 days">
          <div><dt>Answers</dt><dd>{totals.answers}</dd></div>
          <div><dt>Reviews</dt><dd>{totals.reviews}</dd></div>
          <div><dt>Found issues</dt><dd>{totals.issues}</dd></div>
          <p>Last 30 days</p>
        </dl>
        <div className="klide-bot-group">
          <BotRow bot={bot} kind="answer" icon={<AskIcon size={17} />} title="Answers @klide-bot" installed={s.answerInstalled} value={s.answerModel}
            caption="Mention it on a PR or issue and it answers in the thread, read-only." />
          <BotRow bot={bot} kind="review" icon={<ReviewIcon size={17} />} title="Reviews pull requests" installed={s.reviewInstalled} value={s.reviewModel}
            caption="Every push gets a pass or fail against .github/review/REVIEW.md." />
          {bot.notify?.available ? <section className="klide-bot-row" aria-label="Notifications on this Mac">
            <span className="klide-bot-row-icon" aria-hidden="true"><BellIcon size={17} /></span>
            <div className="klide-bot-row-head">
              <div><strong>Notifications on this Mac</strong><span>When it replies, or someone else asks it — even with Klide closed.</span></div>
              <span><Toggle checked={bot.notify.enabled} label="Notifications on this Mac" onChange={on => void bot.setNotify(on)} /></span>
            </div>
          </section> : null}
        </div>
        {s.keyedProviders.length === 0
          ? <p className="scheduled-error" role="status">No model key on {s.repo}. Add one as a repository secret: <code>gh secret set OPENROUTER_API_KEY</code> (or <code>DEEPSEEK_API_KEY</code>).</p>
          : null}
        <h3>How it runs</h3>
        <ol className="klide-bot-flow">
          <li><span>1</span><p>Someone writes <code>@klide-bot</code> or pushes to a PR</p></li>
          <li><span>2</span><p>GitHub Actions runs Klide's agent, <code>klide run</code>, read-only</p></li>
          <li><span>3</span><p>The answer or review lands in the thread</p></li>
        </ol>
        <p className="klide-bot-fineprint">The model is a repository variable, so a change here applies to the next comment or push. Keys stay GitHub secrets and never pass through Klide.</p>
        <button type="button" className="klide-bot-actions-link" onClick={() => void openExternal(`https://github.com/${s.repo}/actions`)}>Open runs on GitHub<span aria-hidden="true"> ↗</span></button>
      </> : <p className="scheduled-instructions">{bot.error ?? "Reading the repository's settings…"}</p>}
      {s && bot.error ? <p className="scheduled-error" role="alert">{bot.error}</p> : null}
    </div>
  </>;
}

const ACTIVITY_FILTERS: { value: BotActivityFilter; label: string }[] = [
  { value: "all", label: "All" }, { value: "mentions", label: "Mentions" }, { value: "reviews", label: "Reviews" },
];

export function KlideBotMentions({ bot }: { bot: KlideBot }) {
  const { items, loading, error } = bot.mentions;
  const [filter, setFilter] = useState<BotActivityFilter>("all");
  const [opening, setOpening] = useState<number | null>(null);
  const id = useId();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const threads = botActivityThreads(items, filter);
  const look = (m: BotMention) => {
    setOpening(m.commentId);
    void lookIntoMention(m).catch(e => notify(errMessage(e), { tone: "error" })).finally(() => setOpening(null));
  };
  return <>
    <div className="bot-activity-filters" role="tablist" aria-label="Bot activity filters">
      {ACTIVITY_FILTERS.map(({ value, label }, index) => <button key={value}
        ref={element => { tabs.current[index] = element; }}
        id={`${id}-${value}`} type="button" role="tab" aria-selected={filter === value}
        aria-controls={`${id}-panel`} tabIndex={filter === value ? 0 : -1}
        onClick={() => setFilter(value)} onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === "Home" ? 0 : event.key === "End" ? 2
            : (index + (event.key === "ArrowRight" ? 1 : -1) + 3) % 3;
          setFilter(ACTIVITY_FILTERS[next].value);
          tabs.current[next]?.focus();
        }}>
        {label}<span className="bot-filter-count">{items.filter(m => activityMatchesFilter(m, value)).length}</span>
      </button>)}
    </div>
    <div className="bot-mentions-toolbar">
      <span>Last 30 days{bot.mentions.checkedAt ? `${GAP}Checked ${new Date(bot.mentions.checkedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}` : ""}</span>
      <button type="button" disabled={loading} onClick={bot.mentions.refresh}>{loading ? "Checking…" : "Refresh"}</button>
    </div>
    {error ? <p className="scheduled-error" role="alert">Couldn't load bot activity: {error}</p> : null}
    <div key={filter} className="bot-activity-panel" id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${filter}`}>
      {!threads.length && !error ? <p className="scheduled-pane-empty" role="status">{loading ? "Checking mentions, replies and reviews…" : filter === "all" ? "No bot activity on this repository's pull requests in the last 30 days." : filter === "mentions" ? "No mentions or replies in the last 30 days." : "No review requests or results in the last 30 days."}</p> : null}
      <ol className="bot-mentions">{threads.map(thread => <li key={`${thread.key}:${filter}`} className="bot-mention bot-thread">
        <div className="bot-mention-heading"><strong>PR #{thread.prNumber}</strong></div>
        {thread.events.slice(0, 2).map(m => <BotActivityEvent key={m.commentId} event={m} opening={opening} onLook={look} />)}
        {thread.events.length > 2 ? <details className="bot-thread-history">
          <summary><span className="bot-thread-disclosure" aria-hidden="true"><ChevronIcon size={12} /></span>Earlier activity ({thread.events.length - 2})</summary>
          {thread.events.slice(2).map(m => <BotActivityEvent key={m.commentId} event={m} opening={opening} onLook={look} />)}
        </details> : null}
      </li>)}</ol>
    </div>
    {items.length ? <p className="bot-mentions-note">Refreshes every 2 minutes while open. Look into it opens your current agent locally; nothing is posted to GitHub.</p> : null}
  </>;
}

function BotActivityEvent({ event: m, opening, onLook }: { event: BotMention; opening: number | null; onLook: (mention: BotMention) => void }) {
  const isBot = m.kind === "reply" || m.kind === "review";
  const isMention = !m.kind || m.kind === "mention";
  const view = () => void openExternal(m.commentUrl).catch(e => notify(errMessage(e), { tone: "error" }));
  return <article className="bot-event">
    <span className="bot-mention-avatar" data-bot={isBot || undefined} aria-hidden="true">
      {isBot ? <KlideMark size={18} /> : <>
      {m.author.slice(0, 1).toUpperCase()}
      <img key={m.author} src={`https://github.com/${encodeURIComponent(m.author)}.png?size=40`}
        alt="" width={20} height={20} loading="lazy" decoding="async" referrerPolicy="no-referrer"
        onError={event => { event.currentTarget.style.display = "none"; }} />
      </>}
    </span>
    <button type="button" className="bot-event-main" onClick={view} title="View on GitHub">
      <span className="bot-event-head">
        <strong data-failed={m.kind === "review" && m.verdict === "fail" || undefined}>{botActivityLabel(m)}</strong>
        <time dateTime={new Date(m.at).toISOString()} title={new Date(m.at).toLocaleString()}>{relativeTime(m.at)}</time>
      </span>
      <span className="bot-event-line">{botActivitySummary(m)}</span>
    </button>
    {isMention ? <button type="button" className="bot-event-look" disabled={opening !== null || !canLookIntoMention()} onClick={() => onLook(m)}>
      {opening === m.commentId ? "Opening…" : "Look into it"}
    </button> : null}
  </article>;
}
