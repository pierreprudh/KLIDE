// The Move card: approve moving a conversation to another machine, then
// watch it go. Replaces the native confirm() the requested-move flow used.
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { ArrowRightIcon } from "../icons";
import { ProviderLogo } from "./ai/icons";
import type { ProviderId } from "../agent/types";
import { providerName } from "../agent/providers";
import { DotOrb } from "./DotOrb";
import "./moveCard.css";

export type MoveStep = "files" | "history" | "start";
export type MoveCardState =
  | { kind: "review" }
  | { kind: "moving"; step: MoveStep }
  | { kind: "failed"; error: string };

export type MoveCardProps = {
  provider: ProviderId;
  title: string;
  project: string;
  machine: string;
  state: MoveCardState;
  onMove: () => void;
  onCancel: () => void;
};

const STEP_TEXT: Record<MoveStep, (machine: string) => string> = {
  files: () => "Sending your project files…",
  history: () => "Sending the conversation…",
  start: (machine) => `Opening it on ${machine}…`,
};

export function MoveCard({ provider, title, project, machine, state, onMove, onCancel }: MoveCardProps) {
  const move = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (state.kind === "review") move.current?.focus({ focusVisible: false } as FocusOptions); }, [state.kind]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === "Escape" && state.kind !== "moving") onCancel(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [state.kind, onCancel]);
  const folder = project.split("/").filter(Boolean).pop() ?? project;
  const moving = state.kind === "moving";

  return createPortal(
    <div className="klide-move-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget && !moving) onCancel(); }}>
      <section className="klide-move-card" role="dialog" aria-modal="true" aria-labelledby="klide-move-title">
        <header>
          <ProviderLogo id={provider} size={30} />
          <div className="klide-move-who">
            <h2 id="klide-move-title" title={title}>{title}</h2>
            <p>{providerName(provider)} · <span title={project}>{folder}</span></p>
          </div>
          <div className="klide-move-where">
            <span>This Mac <ArrowRightIcon size={11} /></span>
            <strong>{machine}</strong>
          </div>
        </header>

        <div className="klide-move-stage" data-moving={moving || undefined}>
          <h3>{moving ? `Moving to ${machine}` : state.kind === "failed" ? "The move stopped" : `Move to ${machine}?`}</h3>
          <p role={state.kind === "failed" ? "alert" : undefined} aria-live="polite">
            {moving && <span className="klide-move-spin" aria-hidden />}
            {moving ? STEP_TEXT[state.step](machine)
              : state.kind === "failed" ? state.error
              : "It keeps working there when this Mac sleeps."}
          </p>
          <div className="klide-move-orb" aria-hidden><DotOrb size={320} speed={moving ? 2.2 : 0.8} route={{ from: "This Mac", to: machine }} /></div>
        </div>

        {!moving && (
          <footer>
            <button type="button" className="klide-button klide-button-ghost" onClick={onCancel}>Cancel</button>
            <button ref={move} type="button" className="klide-button klide-button-primary" onClick={onMove}>
              {state.kind === "failed" ? "Try again" : "Move"}
            </button>
          </footer>
        )}
      </section>
    </div>,
    document.body,
  );
}
