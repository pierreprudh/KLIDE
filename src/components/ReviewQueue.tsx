// One place to finish what your agents started: pick a feature, see what it
// does, what was checked and what deserves a look, then merge or send it back.

import { useState, type ReactNode } from "react";
import { ArrowRightIcon, CheckIcon, CloseIcon, ClockIcon, SuccessIcon, WarningIcon } from "../icons";
import { prCheckPresentation } from "../gitReview";
import { conversationMark } from "../modelIdentity";
import { canMerge, groupReviewQueue, overlapsOf, reviewGroup, reviewGroupLabels, reviewReasons, type ReviewFeature } from "../reviewQueue";
import { relativeTime } from "../time";
import "./scheduled.css";
import "./reviewQueue.css";

export type ReviewQueueProps = {
  features: ReviewFeature[];
  /** The picture of the change, when the feature has one. */
  renderShot?: (feature: ReviewFeature) => ReactNode;
  onMerge: (feature: ReviewFeature) => void;
  onSendBack: (feature: ReviewFeature, note: string) => void;
  onOpenDiff: (feature: ReviewFeature) => void;
  onOpenConversation: (feature: ReviewFeature) => void;
};

export function ReviewQueue(props: ReviewQueueProps) {
  const { features } = props;
  const groups = groupReviewQueue(features);
  const ordered = groups.flatMap(g => g.features);
  const [picked, setPicked] = useState<string | null>(null);
  const current = ordered.find(f => f.id === picked) ?? ordered[0];

  if (!current) return <section className="scheduled-page review-queue" aria-label="Review">
    <div className="scheduled-empty"><SuccessIcon size={28} /><h2>Nothing to review</h2>
      <p>Finished features appear here, with what changed and what was checked.</p></div>
  </section>;

  return <section className="scheduled-page review-queue" aria-label="Review">
    <div className="scheduled-body review-queue-body">
      <nav className="review-queue-list klide-scroll-slim" aria-label="Features"
        onKeyDown={event => {
          const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
          const next = step && ordered[ordered.indexOf(current) + step];
          if (!next) return;
          event.preventDefault();
          setPicked(next.id);
          event.currentTarget.querySelector<HTMLElement>(`[data-feature="${CSS.escape(next.id)}"]`)?.focus();
        }}>
        {groups.map(({ group, features: rows }) => <section key={group} aria-label={reviewGroupLabels[group]}>
          <h2>{reviewGroupLabels[group]} <span>{rows.length}</span></h2>
          {rows.map(feature => <button type="button" key={feature.id} data-feature={feature.id} className="review-queue-row"
            aria-current={feature.id === current.id || undefined} onClick={() => setPicked(feature.id)}>
            <span className="review-queue-mark">{conversationMark(feature.model, feature.provider, 18)?.node}</span>
            <strong>{feature.title}</strong>
            <span className="review-queue-row-note">{rowNote(feature, features)}</span>
          </button>)}
        </section>)}
      </nav>
      <Feature key={current.id} {...props} feature={current} />
    </div>
  </section>;
}

function rowNote(feature: ReviewFeature, all: readonly ReviewFeature[]): string {
  const group = reviewGroup(feature, all);
  if (group === "look") return reviewReasons(feature, all)[0];
  if (group === "ready") return `Checked ${relativeTime(feature.updatedAtMs)}`;
  return feature.running ? "Agent is working" : feature.isDraft ? "Draft" : feature.number === null ? "No pull request yet" : "Checks are running";
}

function Feature({ feature, features, renderShot, onMerge, onSendBack, onOpenDiff, onOpenConversation }: ReviewQueueProps & { feature: ReviewFeature }) {
  const [step, setStep] = useState<"merge" | "back" | null>(null);
  const [note, setNote] = useState("");
  const mark = conversationMark(feature.model, feature.provider, 18);
  // The label may add the model's maker; here the agent's name is enough.
  const agent = mark?.label.split(" · ")[0] ?? "agent";
  const overlaps = overlapsOf(feature, features);
  const reasons = reviewReasons(feature, features).filter(reason => !reason.startsWith("Shares "));
  const shot = renderShot?.(feature);
  const mergeable = canMerge(feature);

  return <main className="scheduled-pane review-queue-detail">
    <div className="review-queue-scroll klide-scroll-slim">
      <header>
        <h1>{feature.title}</h1>
        <div className="review-queue-meta">
          <button type="button" onClick={() => onOpenConversation(feature)} title="Open the conversation">{mark?.node}{agent}</button>
          {feature.number !== null && <span>#{feature.number}</span>}
          <button type="button" onClick={() => onOpenDiff(feature)} title="Open the diff">
            {feature.files.length} files <ins>+{feature.additions}</ins> <del>−{feature.deletions}</del>
          </button>
        </div>
      </header>

      <div className="review-queue-summary">{feature.summary.map(line => <p key={line}>{line}</p>)}</div>
      {shot && <figure>{shot}</figure>}

      {(reasons.length > 0 || overlaps.length > 0) && <section>
        <h3>Worth a look</h3>
        <ul className="review-queue-lines">
          {reasons.map(reason => <li key={reason}><WarningIcon size={16} data-tone="warn" /><span>{reason}</span></li>)}
          {overlaps.map(({ feature: other, files }) => <li key={other.id}><WarningIcon size={16} data-tone="warn" />
            <span>“{other.title}” also changes <code>{files.slice(0, 2).join(", ")}</code>{files.length > 2 && ` and ${files.length - 2} more`}. Whichever merges second may need an update.</span></li>)}
        </ul>
      </section>}

      <section>
        <h3>Checked</h3>
        {feature.checks?.length ? <ul className="review-queue-lines">
          {feature.checks.map(check => {
            const { label, tone } = prCheckPresentation(check.state);
            const Icon = tone === "success" ? CheckIcon : tone === "attention" ? CloseIcon : ClockIcon;
            return <li key={check.name}><Icon size={16} data-tone={tone} /><span>{check.name}</span><small>{label}</small></li>;
          })}
        </ul> : <p>{feature.checks ? "No checks have run on this change." : "GitHub’s checks are unavailable."}</p>}
      </section>
    </div>

    <footer>
      {step === "back" ? <form onSubmit={event => { event.preventDefault(); if (note.trim()) { onSendBack(feature, note.trim()); setStep(null); } }}>
        <textarea autoFocus rows={2} value={note} aria-label="What should change?" placeholder="What should change?"
          onChange={event => setNote(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Escape") setStep(null);
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); }
          }} />
        <button type="button" onClick={() => setStep(null)}>Cancel</button>
        <button type="submit" data-primary disabled={!note.trim()}>Send to {agent}</button>
      </form> : step === "merge" ? <>
        <span>{reasons.length + overlaps.length ? "Merge into main with the points above open?" : "Merge into main?"}</span>
        <button type="button" onClick={() => setStep(null)}>Cancel</button>
        <button type="button" data-primary autoFocus onClick={() => { setStep(null); onMerge(feature); }}>Merge</button>
      </> : <>
        <button type="button" className="review-queue-diff" onClick={() => onOpenDiff(feature)}>Read the diff <ArrowRightIcon size={14} /></button>
        <button type="button" onClick={() => setStep("back")}>Send back</button>
        <button type="button" data-primary disabled={!mergeable} title={mergeable ? undefined : "Needs passing checks and no conflicts"} onClick={() => setStep("merge")}>Merge</button>
      </>}
    </footer>
  </main>;
}
