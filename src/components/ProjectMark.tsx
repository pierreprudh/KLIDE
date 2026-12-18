// ProjectMark — a project's mark: a small liquid-glass orb in its own colours.
//
// Each project gets a colour pair from a short palette, picked by its name
// (or by the person, from the rail's mark picker — `projectMarks.ts`). The
// orb blends the pair corner to corner, the way light bends through coloured
// glass, then a soft highlight sits up-left and a hairline rim catches the
// edge — enough to read as glass at 16px without turning into a gem.
//
// The orb carries its own light, so it reads the same on light and dark
// themes; only the rim's shade follows the theme.

import { useId, type CSSProperties } from "react";
import { useProjectMarkChoice } from "../projectMarks";

/** The palette: each entry a pair of hues the orb blends between. Names are
 *  what a saved choice stores, so they stay stable. */
export const PROJECT_MARK_TINTS: { name: string; from: string; to: string }[] = [
  { name: "wine", from: "oklch(0.62 0.13 350)", to: "oklch(0.52 0.12 300)" },
  { name: "forest", from: "oklch(0.74 0.12 150)", to: "oklch(0.58 0.10 190)" },
  { name: "lavender", from: "oklch(0.78 0.10 285)", to: "oklch(0.70 0.12 330)" },
  { name: "blue", from: "oklch(0.72 0.13 230)", to: "oklch(0.58 0.17 265)" },
  { name: "pink", from: "oklch(0.84 0.08 350)", to: "oklch(0.76 0.10 30)" },
  { name: "ochre", from: "oklch(0.84 0.12 85)", to: "oklch(0.70 0.14 45)" },
  { name: "teal", from: "oklch(0.80 0.10 185)", to: "oklch(0.62 0.11 220)" },
  { name: "clay", from: "oklch(0.76 0.12 50)", to: "oklch(0.62 0.15 20)" },
];

export type ProjectMarkTint = (typeof PROJECT_MARK_TINTS)[number];

/** FNV-1a — small, fast and well spread for short strings. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** The colours a project's name gives it. Pure, so it can be tested. */
export function projectMarkTint(name: string): ProjectMarkTint {
  return PROJECT_MARK_TINTS[hash(name.trim().toLowerCase() || "project") % PROJECT_MARK_TINTS.length];
}

export function tintByName(name: string): ProjectMarkTint | undefined {
  return PROJECT_MARK_TINTS.find((t) => t.name === name);
}

/** The colours a project wears: the person's choice when there is one, the
 *  hashed one otherwise. */
export function useProjectMarkLook(name: string, root?: string): ProjectMarkTint {
  const choice = useProjectMarkChoice(root);
  return (choice && tintByName(choice.tint)) || projectMarkTint(name);
}

/** The orb itself, for a given pair of colours. */
export function GlassOrb({ tint, size = 16, style }: { tint: ProjectMarkTint; size?: number; style?: CSSProperties }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg
      className="klide-project-mark"
      width={size}
      height={size}
      viewBox="0 0 32 32"
      aria-hidden="true"
      style={style}
    >
      <defs>
        {/* The body: the pair, blended corner to corner. */}
        <linearGradient id={`${id}-body`} x1="0.15" y1="0.1" x2="0.85" y2="0.95">
          <stop offset="0" stopColor={tint.from} />
          <stop offset="1" stopColor={tint.to} />
        </linearGradient>
        {/* Depth: the far edge a little deeper, the way a lens darkens. */}
        <radialGradient id={`${id}-depth`} cx="0.42" cy="0.38" r="0.62">
          <stop offset="0.55" stopColor="#000" stopOpacity="0" />
          <stop offset="1" stopColor="#000" stopOpacity="0.16" />
        </radialGradient>
        {/* The highlight: soft light pooled up-left. */}
        <radialGradient id={`${id}-light`} cx="0.36" cy="0.26" r="0.42">
          <stop offset="0" stopColor="#fff" stopOpacity="0.85" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        {/* The rim: bright where the light hits, gone underneath. */}
        <linearGradient id={`${id}-rim`} x1="0.2" y1="0" x2="0.8" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.9" />
          <stop offset="0.5" stopColor="#fff" stopOpacity="0.15" />
          <stop offset="1" stopColor="#fff" stopOpacity="0.45" />
        </linearGradient>
      </defs>
      <circle cx="16" cy="16" r="15" fill={`url(#${id}-body)`} />
      <circle cx="16" cy="16" r="15" fill={`url(#${id}-depth)`} />
      <circle cx="16" cy="16" r="15" fill={`url(#${id}-light)`} />
      <circle cx="16" cy="16" r="14.4" fill="none" stroke={`url(#${id}-rim)`} strokeWidth="1.2" />
      <circle className="klide-project-mark-edge" cx="16" cy="16" r="15.5" fill="none" strokeWidth="1" />
    </svg>
  );
}

/** `root` is the project's folder: with it, a colour the person chose wins. */
export function ProjectMark({ name, root, size = 16 }: { name: string; root?: string; size?: number }) {
  return <GlassOrb tint={useProjectMarkLook(name, root)} size={size} />;
}
