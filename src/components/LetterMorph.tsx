// One short label becoming another, letter by letter: each letter travels to
// its counterpart's place while it dissolves into it, left to right, and the
// label's width follows. At rest it is plain text (kerning, ellipsis and any
// shimmer class intact); the letters exist only while it changes.
import { useLayoutEffect, useRef } from "react";

const DURATION = 420;
const STAGGER = 16;
const SETTLE = 160;
const EASE = "cubic-bezier(0.32, 0.72, 0, 1)"; // --ease-soft

export type LetterPair = { from?: string; to?: string };

/** Letters paired by place; the longer label's tail has no counterpart. */
export function pairLetters(from: string, to: string): LetterPair[] {
  const a = Array.from(from);
  const b = Array.from(to);
  return Array.from({ length: Math.max(a.length, b.length) }, (_, i) => ({ from: a[i], to: b[i] }));
}

/** Where each letter of a laid-out text sits, and the text's width. */
function measure(holder: HTMLElement): { xs: number[]; width: number } {
  const box = holder.getBoundingClientRect();
  const node = holder.firstChild;
  const xs: number[] = [];
  let at = 0;
  for (const letter of Array.from(node?.textContent ?? "")) {
    const range = document.createRange();
    range.setStart(node!, at);
    at += letter.length;
    range.setEnd(node!, at);
    xs.push(range.getBoundingClientRect().left - box.left);
  }
  return { xs, width: box.width };
}

export function LetterMorph({ text, className }: { text: string; className?: string }) {
  const root = useRef<HTMLSpanElement>(null);
  const settled = useRef<HTMLSpanElement>(null);
  const shown = useRef(text);

  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = text;
    const el = root.current;
    const rest = settled.current;
    if (!el || !rest || before === text || !el.animate) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    const layer = document.createElement("span");
    layer.setAttribute("aria-hidden", "true");
    layer.style.cssText = "position:absolute;left:0;top:0;white-space:pre;pointer-events:none";
    layer.textContent = before;
    el.style.position = "relative";
    el.appendChild(layer);
    const old = measure(layer);
    const next = measure(rest);
    layer.textContent = "";

    // The clipping parent caps a long name; the width stops there too.
    const cap = parseFloat(getComputedStyle(el.parentElement!).maxWidth) || Infinity;
    el.style.display = "inline-block";
    const pairs = pairLetters(before, text);
    const total = DURATION + STAGGER * (pairs.length - 1);
    const running = [
      el.animate([{ width: `${Math.min(old.width, cap)}px` }, { width: `${Math.min(next.width, cap)}px` }], { duration: total, easing: EASE, fill: "both" }),
      rest.animate([{ opacity: 0 }, { opacity: 1 }], { duration: SETTLE, delay: total, fill: "both" }),
      layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: SETTLE, delay: total, fill: "both" }),
    ];
    pairs.forEach(({ from, to }, i) => {
      const x0 = old.xs[i] ?? next.xs[i];
      const x1 = next.xs[i] ?? old.xs[i];
      const letter = (char: string, frames: Keyframe[]) => {
        const span = document.createElement("span");
        span.textContent = char;
        span.style.cssText = "position:absolute;left:0;top:0";
        layer.appendChild(span);
        running.push(span.animate(frames, { duration: DURATION, delay: STAGGER * i, easing: EASE, fill: "both" }));
      };
      const start = `translateX(${x0}px)`;
      const end = `translateX(${x1}px)`;
      if (from === to) {
        letter(from!, [{ transform: start }, { transform: end }]);
        return;
      }
      if (from) letter(from, [{ transform: start, opacity: 1, filter: "blur(0)" }, { transform: end, opacity: 0, filter: "blur(3px)" }]);
      if (to) letter(to, [{ transform: start, opacity: 0, filter: "blur(3px)" }, { transform: end, opacity: 1, filter: "blur(0)" }]);
    });

    const settle = () => {
      running.forEach((animation) => animation.cancel());
      layer.remove();
      el.style.display = "";
      el.style.position = "";
    };
    const timer = window.setTimeout(settle, total + SETTLE);
    return () => { window.clearTimeout(timer); settle(); };
  }, [text]);

  return <span ref={root}><span ref={settled} className={className}>{text}</span></span>;
}
