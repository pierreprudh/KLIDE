// The Move card: approve moving a conversation to another machine, watch it
// go, then open it there. Replaces the native confirm() the requested-move
// flow used. The art holds still until Move; the steps run along the bottom.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ProviderLogo } from "./ai/icons";
import type { ProviderId } from "../agent/types";
import { providerName } from "../agent/providers";
import { TripGlobe } from "./moveArt";
import { ChevronIcon } from "../icons";
import { Z } from "../zLayers";
import "./moveCard.css";

export type MoveStep = "files" | "history" | "start";
export type MoveCardState =
  | { kind: "review" }
  | { kind: "moving"; step: MoveStep }
  | { kind: "done" }
  | { kind: "failed"; error: string };

export type MoveStats = { messages?: number; context?: number; bytes?: number };

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
function size(bytes: number) {
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (bytes >= 1000 && i < units.length - 1) { bytes /= 1000; i++; }
  return `${bytes < 10 && i ? bytes.toFixed(1) : Math.round(bytes)} ${units[i]}`;
}

/** Just the gist: the card says what stopped, not the whole diagnosis. */
const firstSentence = (text: string) => text.trim().match(/^.*?[.!?](?=\s|$)/)?.[0] ?? text.trim();

export type MoveCardProps = {
  /** Unknown when the move failed before its conversation was found. */
  provider?: ProviderId;
  title: string;
  project: string;
  machine: string;
  state: MoveCardState;
  onMove: () => void;
  onCancel: () => void;
  onOpen: () => void;
  /** False when a landed move can't be opened here: Close only. */
  canOpen?: boolean;
  /** What travels: shown as a quiet row under the title when known. */
  stats?: MoveStats;
  /** Drawn in place, without the scrim: for previews. */
  inline?: boolean;
};

const STEPS: { id: MoveStep; label: string }[] = [
  { id: "files", label: "Files" },
  { id: "history", label: "Conversation" },
  { id: "start", label: "Starting" },
];

/** Grows or shrinks to its content smoothly, fading the new content in:
 *  the footer morphs from the choice, to the steps, to the way out. */
function Morph({ children, id }: { children: ReactNode; id: string }) {
  const inner = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number>();
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    const measure = () => setHeight(el.offsetHeight);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  return (
    <div className="klide-move-morph" style={{ height }}>
      <div ref={inner}><div key={id} className="klide-move-morph-in">{children}</div></div>
    </div>
  );
}

export function MoveCard({ provider, title, project, machine, state, onMove, onCancel, onOpen, canOpen = true, stats, inline }: MoveCardProps) {
  const primary = useRef<HTMLButtonElement>(null);
  const section = useRef<HTMLElement>(null);
  const { kind } = state;
  useEffect(() => { if (kind !== "moving") primary.current?.focus(); }, [kind]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && kind !== "moving") onCancel();
      // A modal keeps Tab inside itself.
      if (event.key === "Tab" && !inline && section.current) {
        const stops = [...section.current.querySelectorAll<HTMLElement>("button:not([disabled])")];
        if (!stops.length) { event.preventDefault(); return; }
        const [first, last] = [stops[0], stops[stops.length - 1]];
        const at = document.activeElement;
        if (event.shiftKey && (at === first || !section.current.contains(at))) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && (at === last || !section.current.contains(at))) { event.preventDefault(); first.focus(); }
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [kind, onCancel, inline]);
  const [details, setDetails] = useState(false);
  const hasStats = !!stats && Object.values(stats).some((v) => v != null);
  const statsRef = useRef<HTMLDListElement>(null);
  const folder = project.split("/").filter(Boolean).pop() ?? project;
  const at = kind === "moving" ? STEPS.findIndex((s) => s.id === state.step) : kind === "done" ? STEPS.length : -1;

  const card = (
    <section ref={section} className="klide-move-card" role="dialog" aria-modal={!inline} aria-labelledby="klide-move-title" data-state={kind}>
      <div className="klide-move-stage">
        <TripGlobe width={402} height={236} from="This Mac" to={machine}
          mode={kind === "moving" ? "flying" : kind === "done" ? "landed" : kind === "failed" ? "stopped" : "rest"} />
      </div>

      <div className="klide-move-body">
        <p className="klide-move-eyebrow">
          {provider && <ProviderLogo id={provider} size={14} />}
          <span>{provider ? providerName(provider) : "Conversation"}</span>
          {folder && <span className="klide-move-project" title={project}>{folder}</span>}
        </p>
        <div className="klide-move-title">
          <h2 id="klide-move-title" title={title}>{title}</h2>
          {hasStats && (
            <button type="button" className="klide-move-more" aria-expanded={details} aria-controls="klide-move-stats"
              aria-label={details ? "Hide details" : "Show details"} onClick={() => setDetails((d) => !d)}>
              <ChevronIcon open={details} size={14} />
            </button>
          )}
        </div>
        {hasStats && (
          <div className="klide-move-reveal" data-open={details} aria-hidden={!details}
            style={{ height: details ? statsRef.current?.scrollHeight : 0 }}>
            <dl ref={statsRef} id="klide-move-stats" className="klide-move-stats">
              {stats.messages != null && <div><dt>Messages</dt><dd>{compact.format(stats.messages)}</dd></div>}
              {stats.context != null && <div><dt>Context</dt><dd>{compact.format(stats.context)}</dd></div>}
              {stats.bytes != null && <div><dt>Files</dt><dd>{size(stats.bytes)}</dd></div>}
            </dl>
          </div>
        )}
        {kind === "failed" && <p key={state.error} className="klide-move-error" role="alert" title={state.error}>{firstSentence(state.error)}</p>}
      </div>

      <Morph id={kind === "done" ? "done" : kind === "moving" ? "moving" : "choose"}>
        {kind === "moving" || kind === "done" ? (
          <footer className="klide-move-steps" aria-live="polite">
            <ol>
              {STEPS.map((step, i) => (
                <li key={step.id} data-step={i < at ? "done" : i === at ? "now" : "next"}>{step.label}</li>
              ))}
            </ol>
            <div className="klide-move-track"><span style={{ transform: `scaleX(${kind === "done" ? 1 : (at + 0.5) / STEPS.length})` }} /></div>
            {kind === "done" && (
              <div className="klide-move-actions">
                <button ref={canOpen ? undefined : primary} type="button" className="klide-button klide-button-ghost" onClick={onCancel}>Close</button>
                {canOpen && <button ref={primary} type="button" className="klide-button klide-button-primary" onClick={onOpen}>Open in Klide</button>}
              </div>
            )}
          </footer>
        ) : (
          <footer className="klide-move-actions">
            <button type="button" className="klide-button klide-button-ghost" onClick={onCancel}>Cancel</button>
            <button ref={primary} type="button" className="klide-button klide-button-primary" onClick={onMove}>
              {kind === "failed" ? "Try again" : `Move to ${machine}`}
            </button>
          </footer>
        )}
      </Morph>
    </section>
  );
  if (inline) return card;
  return createPortal(
    <div className="klide-move-scrim" style={{ zIndex: Z.modal }} onMouseDown={(e) => { if (e.target === e.currentTarget && kind !== "moving") onCancel(); }}>{card}</div>,
    document.body,
  );
}
