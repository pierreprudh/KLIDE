// Shows the Move card from plain async code (the requested-move flow) and
// hands back a small controller: wait for Move, report steps, show an error,
// finish. One card at a time; it lives in its own root under <body>.
import { createRoot, type Root } from "react-dom/client";
import { MoveCard, type MoveCardProps, type MoveCardState, type MoveInstall, type MoveSetupStep, type MoveStep } from "./MoveCard";

type Fixed = Omit<MoveCardProps, "state" | "onMove" | "onCancel" | "onOpen" | "inline">;

export type MoveCardControl = {
  /** Resolves true on Move (or Try again), false on Cancel, Escape or the scrim. */
  approved: () => Promise<boolean>;
  setup: (kind: MoveSetupStep) => void;
  install: (install: MoveInstall) => Promise<boolean>;
  step: (step: MoveStep) => void;
  failed: (error: string) => void;
  /** Shows the landed state; resolves true on Open in Klide, false on Close.
   *  Without `canOpen` it offers only Close. */
  done: (canOpen?: boolean) => Promise<boolean>;
  /** The conversation already lives on `machine`; resolves true on Open in Klide. */
  already: (fields: Fixed) => Promise<boolean>;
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
  let canOpen = true;
  // Focus goes back where it was when the card closes.
  const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let answer: ((value: boolean) => void) | null = null;
  const reply = (value: boolean) => { const settle = answer; answer = null; settle?.(value); };
  let closed = false;
  // After close every call is a no-op: a move still running behind a newer
  // card keeps going, it just has nothing left to draw on.
  const render = () => closed || root.render(
    <MoveCard {...fixed} state={state} canOpen={canOpen} onMove={() => reply(true)} onCancel={() => { reply(false); control.close(); }} onOpen={() => reply(true)} />,
  );
  const wait = () => new Promise<boolean>((resolve) => {
    reply(false);
    if (closed) resolve(false); else answer = resolve;
  });
  const control: MoveCardControl = {
    approved: () => { const next = wait(); render(); return next; },
    setup: (kind) => { state = { kind }; render(); },
    install: async (install) => {
      state = { kind: "offer", label: install.label };
      if (!await control.approved() || closed) return false;
      const next = wait();
      state = { kind: "installing", install, onDone: reply };
      render();
      const success = await next;
      if (closed) return false;
      if (!success) throw new Error("Couldn’t install " + install.label + " on " + fixed.machine + ".");
      return true;
    },
    step: (step) => { state = { kind: "moving", step }; render(); },
    review: (fields) => { fixed = fields; state = { kind: "review" }; render(); },
    already: (fields) => { fixed = fields; state = { kind: "already" }; return control.approved(); },
    failed: (error) => { state = { kind: "failed", error }; render(); },
    done: (open = true) => { canOpen = open; state = { kind: "done" }; const next = wait(); render(); return next.finally(() => control.close()); },
    close: () => {
      if (closed) return;
      closed = true;
      if (showing === control) showing = null;
      reply(false);
      // Unmount after the current event, so React isn't torn down mid-handler.
      queueMicrotask(() => { root.unmount(); host.remove(); if (before?.isConnected) before.focus(); });
    },
  };
  showing = control;
  return control;
}
