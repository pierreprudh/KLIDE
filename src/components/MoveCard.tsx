// The Move card: approve moving a conversation to another machine, then
// watch it go. Replaces the native confirm() the requested-move flow used.
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { ArrowRightIcon, MachineIcon, ThisMacIcon } from "../icons";
import "./moveCard.css";

export type MoveStep = "files" | "history" | "start";
export type MoveCardState =
  | { kind: "review" }
  | { kind: "moving"; step: MoveStep }
  | { kind: "failed"; error: string };

export type MoveCardProps = {
  agent: string;
  title: string;
  project: string;
  machine: string;
  /** Leave the terminal session idle: shown when the move takes a native CLI session. */
  native: boolean;
  state: MoveCardState;
  onMove: () => void;
  onCancel: () => void;
};

const STEPS: { id: MoveStep; label: (machine: string) => string }[] = [
  { id: "files", label: () => "Sending project files" },
  { id: "history", label: () => "Sending the conversation" },
  { id: "start", label: (machine) => `Opening it on ${machine}` },
];

export function MoveCard({ agent, title, project, machine, native, state, onMove, onCancel }: MoveCardProps) {
  const move = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (state.kind === "review") move.current?.focus(); }, [state.kind]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === "Escape" && state.kind !== "moving") onCancel(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [state.kind, onCancel]);
  const folder = project.split("/").filter(Boolean).pop() ?? project;
  const at = state.kind === "moving" ? STEPS.findIndex((s) => s.id === state.step) : -1;

  return createPortal(
    <div className="klide-move-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget && state.kind !== "moving") onCancel(); }}>
      <section className="klide-move-card" role="dialog" aria-modal="true" aria-labelledby="klide-move-title">
        <h2 id="klide-move-title">{state.kind === "moving" ? `Moving to ${machine}` : `Move to ${machine}?`}</h2>
        <p className="klide-move-convo">{agent} · “{title}”</p>

        <div className="klide-move-route" aria-label={`From this Mac to ${machine}`}>
          <span><ThisMacIcon size={18} />This Mac</span>
          <ArrowRightIcon size={14} />
          <span><MachineIcon size={18} />{machine}</span>
        </div>

        {state.kind === "moving" ? (
          <ol className="klide-move-steps">
            {STEPS.map((step, i) => (
              <li key={step.id} data-state={i < at ? "done" : i === at ? "now" : "next"}>{step.label(machine)}</li>
            ))}
          </ol>
        ) : (
          <dl className="klide-move-facts">
            <dt>Project</dt><dd title={project}>{folder}</dd>
            <dt>Takes</dt><dd>History, uncommitted changes and new files</dd>
            {native && <><dt>After</dt><dd>Continue in Klide. Leave the terminal session idle.</dd></>}
          </dl>
        )}

        {state.kind === "failed" && <p className="klide-move-error" role="alert">{state.error}</p>}

        <footer>
          {state.kind === "moving" ? (
            <span className="klide-move-hint">It keeps working when this Mac sleeps.</span>
          ) : (
            <>
              <button type="button" className="klide-button klide-button-ghost" onClick={onCancel}>Cancel</button>
              <button ref={move} type="button" className="klide-button klide-button-primary" onClick={onMove}>
                {state.kind === "failed" ? "Try again" : "Move"}
              </button>
            </>
          )}
        </footer>
      </section>
    </div>,
    document.body,
  );
}
