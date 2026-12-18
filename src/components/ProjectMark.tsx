// ProjectMark — a project's own small mark, in the Klide logo's language.
//
// The logo is a ring of six ink pebbles, one of them tinted. A project's mark
// is a smaller cousin generated from its name: three to five pebbles (never
// six, so no project wears the logo itself), each with its own irregular
// outline, the ring turned to its own angle, and one pebble tinted in the
// project's hue. The same name always draws the same mark.
//
// Ink is the theme's strong text colour and the tint is mixed toward it, so a
// mark reads in light and dark themes alike without a rule per theme, and
// stays as quiet as the logo is.

const BOX = 24;

/** FNV-1a — small, fast and well spread for short strings. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A tiny deterministic stream of numbers from one seed (mulberry32). */
function stream(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const r1 = (n: number) => Math.round(n * 100) / 100;

/** One pebble: a closed, smooth outline through a few points around an
 *  ellipse, each pushed in or out a little — Catmull-Rom through the points,
 *  written as cubic Béziers. */
function pebblePath(cx: number, cy: number, rx: number, ry: number, angle: number, next: () => number): string {
  const n = 7;
  const points: [number, number][] = [];
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  for (let i = 0; i < n; i++) {
    const t = (i / n) * Math.PI * 2;
    const k = 0.86 + next() * 0.24;
    const x = Math.cos(t) * rx * k;
    const y = Math.sin(t) * ry * k;
    points.push([cx + x * cos - y * sin, cy + x * sin + y * cos]);
  }
  let d = `M${r1(points[0][0])} ${r1(points[0][1])}`;
  for (let i = 0; i < n; i++) {
    const p0 = points[(i - 1 + n) % n];
    const p1 = points[i];
    const p2 = points[(i + 1) % n];
    const p3 = points[(i + 2) % n];
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += `C${r1(c1[0])} ${r1(c1[1])} ${r1(c2[0])} ${r1(c2[1])} ${r1(p2[0])} ${r1(p2[1])}`;
  }
  return `${d}Z`;
}

export type ProjectMarkShape = { pebbles: string[]; accent: number; hue: number };

/** The mark for a name. Pure, so it can be tested. */
export function projectMarkShape(name: string): ProjectMarkShape {
  const seed = hash(name.trim().toLowerCase() || "project");
  const next = stream(seed);
  const count = 3 + (seed % 3); // 3, 4 or 5
  // Fewer pebbles sit further out and grow, so every mark fills its box.
  const ring = count === 3 ? 6.2 : count === 4 ? 6.8 : 7.3;
  const size = count === 3 ? 4.6 : count === 4 ? 4.1 : 3.5;
  const turn = next() * Math.PI * 2;
  const pebbles: string[] = [];
  for (let i = 0; i < count; i++) {
    const a = turn + (i / count) * Math.PI * 2;
    const cx = BOX / 2 + Math.cos(a) * ring;
    const cy = BOX / 2 + Math.sin(a) * ring;
    // Long side along the ring, like the logo's, with a little wobble.
    const tilt = a + Math.PI / 2 + (next() - 0.5) * 0.7;
    const stretch = 1.12 + next() * 0.22;
    pebbles.push(pebblePath(cx, cy, size * stretch, size / stretch, tilt, next));
  }
  // Olive (roughly 70°–125°) reads as mud next to ink; it moves on to teal.
  const raw = seed % 360;
  const hue = raw >= 70 && raw < 125 ? raw + 110 : raw;
  return { pebbles, accent: Math.floor(next() * count), hue };
}

export function ProjectMark({ name, size = 14 }: { name: string; size?: number }) {
  const { pebbles, accent, hue } = projectMarkShape(name);
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${BOX} ${BOX}`}
      aria-hidden="true"
      style={{ display: "block", flexShrink: 0 }}
    >
      {pebbles.map((d, i) => (
        <path
          key={i}
          d={d}
          fill={
            i === accent
              ? `color-mix(in oklch, oklch(0.6 0.14 ${hue}) 72%, var(--fg-strong))`
              : "var(--fg-strong)"
          }
        />
      ))}
    </svg>
  );
}
