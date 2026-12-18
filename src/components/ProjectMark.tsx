// ProjectMark — a project's mark: a small liquid-glass orb in its own colours.
//
// Each project gets a colour pair from a short palette, picked by its name
// (or by the person, from the rail's mark picker — `projectMarks.ts`). The
// orb holds a small pixel mosaic stepping from one colour of the pair to the
// other, scattered by the project's name; over it sits the glass — highlight,
// caustic, glint and hairline rims.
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

/** A small deterministic stream of numbers from one seed (mulberry32). */
function stream(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Cells per side of the mosaic inside the glass. */
const GRID = 6;

/** The mosaic inside a project's orb: for each cell, a step along the
 *  project's colour pair (0 = the lightest `from`, 4 = the deepest `to`).
 *  The steps follow the diagonal, so the pixels read as a gradient, and the
 *  name scatters them a little, so every project's mosaic is its own. Pure,
 *  so it can be tested. */
export function projectMarkPixels(seed: string): number[] {
  const next = stream(hash(seed.trim().toLowerCase() || "project") ^ 0x9e3779b9);
  // Each layout has its own light: the gradient runs in any of eight
  // directions, scatters by its own amount, and sometimes pools around a
  // point instead of running edge to edge — so no two orbs read alike.
  const angle = Math.floor(next() * 8) * (Math.PI / 4);
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  const scatter = 1.2 + next() * 1.6;
  const pooled = next() < 0.35;
  const px = next() * (GRID - 1);
  const py = next() * (GRID - 1);
  const reach = Math.hypot(GRID - 1, GRID - 1);
  const cells: number[] = [];
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const cx = x - (GRID - 1) / 2;
      const cy = y - (GRID - 1) / 2;
      const along = pooled
        ? Math.hypot(x - px, y - py) / reach
        : ((cx * dx + cy * dy) / reach) + 0.5;
      const step = Math.round(along * 4 + (next() - 0.5) * scatter);
      cells.push(Math.max(0, Math.min(4, step)));
    }
  }
  return cells;
}

/** The colours a project's name gives it. Pure, so it can be tested. */
export function projectMarkTint(name: string): ProjectMarkTint {
  return PROJECT_MARK_TINTS[hash(name.trim().toLowerCase() || "project") % PROJECT_MARK_TINTS.length];
}

export function tintByName(name: string): ProjectMarkTint | undefined {
  return PROJECT_MARK_TINTS.find((t) => t.name === name);
}

/** The colours a project wears and the seed its pixels are laid out from:
 *  the person's choices where they made them, its name's otherwise. */
export function useProjectMarkLook(name: string, root?: string): { tint: ProjectMarkTint; seed: string } {
  const choice = useProjectMarkChoice(root);
  return {
    tint: (choice?.tint && tintByName(choice.tint)) || projectMarkTint(name),
    seed: choice?.seed ?? name,
  };
}

/** The orb itself, for a given pair of colours.
 *
 *  Built the way Apple draws glass, back to front: a soft contact shadow; the
 *  body, the pair blended corner to corner; depth darkening toward the edge;
 *  a caustic — light that passed through the glass pooling at the bottom; the
 *  glossy cap across the top; one crisp specular glint; and at the edge three
 *  hairlines — a bright refracted rim, a faint chromatic fringe where the
 *  glass splits the light, and the theme's outline. Every line is a true
 *  hairline at any size (`non-scaling-stroke`), so the rim stays fine whether
 *  the orb is 16px in the rail or 72px in the picker. */
export function GlassOrb({
  tint,
  seed = tint.name,
  size = 16,
  style,
}: {
  tint: ProjectMarkTint;
  /** What scatters the pixels inside — the project's name. */
  seed?: string;
  size?: number;
  style?: CSSProperties;
}) {
  const id = `orb${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const u = (name: string) => `url(#${id}-${name})`;
  // A hairline in screen pixels: half a pixel on a Retina rail, a touch more
  // when the orb is shown large.
  const hair = size >= 40 ? 0.75 : 0.5;
  // The five steps between the pair, lightest to deepest.
  const tones = [
    `color-mix(in oklch, ${tint.from} 72%, white)`,
    tint.from,
    `color-mix(in oklch, ${tint.from}, ${tint.to})`,
    tint.to,
    `color-mix(in oklch, ${tint.to} 80%, black)`,
  ];
  const cell = 56 / GRID;
  return (
    <svg
      className="klide-project-mark"
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      style={style}
    >
      <defs>
        <radialGradient id={`${id}-depth`} cx="0.46" cy="0.4" r="0.6">
          <stop offset="0.62" stopColor="#000" stopOpacity="0" />
          <stop offset="0.92" stopColor="#000" stopOpacity="0.14" />
          <stop offset="1" stopColor="#000" stopOpacity="0.22" />
        </radialGradient>
        <radialGradient id={`${id}-caustic`} cx="0.5" cy="0.86" r="0.46" fx="0.5" fy="0.95">
          <stop offset="0" stopColor="#fff" stopOpacity="0.62" />
          <stop offset="0.45" stopColor="#fff" stopOpacity="0.18" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${id}-cap`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.72" />
          <stop offset="0.55" stopColor="#fff" stopOpacity="0.16" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <radialGradient id={`${id}-glint`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#fff" stopOpacity="0.95" />
          <stop offset="0.6" stopColor="#fff" stopOpacity="0.35" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${id}-rim`} x1="0.25" y1="0" x2="0.75" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.95" />
          <stop offset="0.38" stopColor="#fff" stopOpacity="0.12" />
          <stop offset="0.7" stopColor="#fff" stopOpacity="0.08" />
          <stop offset="1" stopColor="#fff" stopOpacity="0.7" />
        </linearGradient>
        <linearGradient id={`${id}-fringe`} x1="0" y1="0.2" x2="1" y2="0.8">
          <stop offset="0" stopColor="oklch(0.86 0.12 200)" stopOpacity="0.7" />
          <stop offset="0.5" stopColor="#fff" stopOpacity="0" />
          <stop offset="1" stopColor="oklch(0.82 0.13 340)" stopOpacity="0.7" />
        </linearGradient>
        <radialGradient id={`${id}-shadow`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#000" stopOpacity="0.16" />
          <stop offset="1" stopColor="#000" stopOpacity="0" />
        </radialGradient>
        <clipPath id={`${id}-clip`}>
          <circle cx="32" cy="31" r="28" />
        </clipPath>
      </defs>

      {/* The orb floats a little above the ground: its shadow sits lower,
          smaller and softer than a resting one, with air in between. */}
      <ellipse cx="32" cy="60.5" rx="15" ry="2.4" fill={u("shadow")} />

      <g transform="translate(32 28.5) scale(0.92) translate(-32 -31)">
      <g clipPath={u("clip")}>
        {/* The body: the pair as pixels, seen through the glass. */}
        <g shapeRendering="crispEdges">
          {projectMarkPixels(seed).map((tone, i) => (
            <rect
              key={i}
              x={4 + (i % GRID) * cell}
              y={3 + Math.floor(i / GRID) * cell}
              width={cell + 0.05}
              height={cell + 0.05}
              fill={tones[tone]}
            />
          ))}
        </g>
        <circle cx="32" cy="31" r="28" fill={u("depth")} />
        <circle cx="32" cy="31" r="28" fill={u("caustic")} />
        {/* The glossy cap: a wide lens of light across the top. */}
        <ellipse cx="32" cy="17.5" rx="21" ry="13" fill={u("cap")} />
        {/* The glint: one small, crisp reflection of the light source. */}
        <ellipse cx="22.5" cy="14.5" rx="6.2" ry="3.4" transform="rotate(-32 22.5 14.5)" fill={u("glint")} />
      </g>

      <circle cx="32" cy="31" r="27.6" fill="none" stroke={u("rim")} strokeWidth={hair} vectorEffect="non-scaling-stroke" />
      <circle cx="32" cy="31" r="27.1" fill="none" stroke={u("fringe")} strokeWidth={hair * 0.8} vectorEffect="non-scaling-stroke" />
      <circle className="klide-project-mark-edge" cx="32" cy="31" r="28" fill="none" strokeWidth={hair} vectorEffect="non-scaling-stroke" />
      </g>
    </svg>
  );
}

/** `root` is the project's folder: with it, a colour the person chose wins. */
export function ProjectMark({ name, root, size = 16 }: { name: string; root?: string; size?: number }) {
  const { tint, seed } = useProjectMarkLook(name, root);
  return <GlassOrb tint={tint} seed={seed} size={size} />;
}
