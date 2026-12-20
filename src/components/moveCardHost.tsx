// Shows the Move card from plain async code (the requested-move flow) and
// hands back a small controller: wait for Move, report steps, show an error,
// finish. One card at a time; it lives in its own root under <body>.
import { createRoot, type Root } from "react-dom/client";
import { MoveCard, type MoveCardProps, type MoveCardState, type MoveStep } from "./MoveCard";

type Fixed = Omit<MoveCardProps, "state" | "onMove" | "onCancel" | "onOpen" | "inline">;

export type MoveCardControl = {
  /** Resolves true on Move (or Try again), false on Cancel, Escape or the scrim. */
  approved: () => Promise<boolean>;
  step: (step: MoveStep) => void;
  failed: (error: string) => void;
  /** Shows the landed state; resolves true on Open in Klide, false on Close. */
  done: () => Promise<boolean>;
  /** Back to review with fuller fields, after a failure before review. */
  review: (fields: Fixed) => void;
  close: () => void;
};

let showing: MoveCardControl | null = null;

export function showMoveCard(initial: Fixed): MoveCardControl {
  let fixed = initial;
  showing?.close();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root: Root = createRoot(host);
  let state: MoveCardState = { kind: "review" };
  let answer: ((value: boolean) => void) | null = null;
  const reply = (value: boolean) => { const settle = answer; answer = null; settle?.(value); };
  const render = () => root.render(
    <MoveCard {...fixed} state={state} onMove={() => reply(true)} onCancel={() => { reply(false); control.close(); }} onOpen={() => reply(true)} />,
  );
  const wait = () => new Promise<boolean>((resolve) => { answer = resolve; });
  const control: MoveCardControl = {
    approved: () => { const next = wait(); render(); return next; },
    step: (step) => { state = { kind: "moving", step }; render(); },
    review: (fields) => { fixed = fields; state = { kind: "review" }; render(); },
    failed: (error) => { state = { kind: "failed", error }; render(); },
    done: () => { state = { kind: "done" }; const next = wait(); render(); return next.finally(() => control.close()); },
    close: () => {
      if (showing !== control) return;
      showing = null;
      reply(false);
      // Unmount after the current event, so React isn't torn down mid-handler.
      queueMicrotask(() => { root.unmount(); host.remove(); });
    },
  };
  showing = control;
  return control;
}
