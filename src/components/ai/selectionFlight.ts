// Selected code lifting off the editor and settling as its card in the chat.
//
// Not `morph()`: a view transition holds the whole page still as a picture,
// and the person may already be typing or selecting again. This moves one
// overlay, and follows the card, which itself moves while the box grows.
import { Z } from "../../zLayers";

export type Rect = { left: number; top: number; width: number; height: number };

const DURATION = 460;
/** Decelerates the whole way: it leaves with the hand and lands softly. */
const ease = (t: number) => 1 - Math.pow(1 - t, 4);

export function between(from: Rect, to: Rect, t: number): Rect {
  const at = (a: number, b: number) => a + (b - a) * t;
  return { left: at(from.left, to.left), top: at(from.top, to.top), width: at(from.width, to.width), height: at(from.height, to.height) };
}

/** Returns a function that ends the flight early, with the card in place. */
export function flyIntoCard(from: Rect, card: HTMLElement, lineSize: number): () => void {
  if (typeof matchMedia !== "function" || matchMedia("(prefers-reduced-motion: reduce)").matches) return () => {};
  const ghost = card.cloneNode(true) as HTMLElement;
  ghost.classList.add("klide-code-card-ghost");
  ghost.setAttribute("aria-hidden", "true");
  ghost.querySelector(".klide-code-card-remove")?.remove();
  ghost.inert = true;
  ghost.style.zIndex = String(Z.popover);
  const head = ghost.querySelector<HTMLElement>(".klide-code-card-head");
  const code = ghost.querySelector<HTMLElement>("code");
  const small = parseFloat(getComputedStyle(card.querySelector("code") ?? card).fontSize) || 11;
  document.body.append(ghost);
  card.style.opacity = "0";

  let frame = 0;
  let start = 0;
  const done = () => {
    cancelAnimationFrame(frame);
    ghost.remove();
    card.style.opacity = "";
  };
  const step = (now: number) => {
    start ||= now;
    const t = Math.min(1, (now - start) / DURATION);
    if (t === 1 || !card.isConnected) return done();
    const p = ease(t);
    const { left, top, width, height } = between(from, card.getBoundingClientRect(), p);
    Object.assign(ghost.style, { transform: `translate(${left}px, ${top}px)`, width: `${width}px`, height: `${height}px` });
    // The name arrives once the code is on its way; the code shrinks with it.
    if (head) head.style.opacity = String(Math.max(0, (p - 0.8) / 0.2));
    if (code) {
      code.style.fontSize = `${lineSize + (small - lineSize) * p}px`;
      code.style.transform = `translateY(${(1 - p) * -22}px)`;
    }
    frame = requestAnimationFrame(step);
  };
  step(performance.now());
  return done;
}
