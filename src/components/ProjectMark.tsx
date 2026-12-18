// ProjectMark — a project's own small mark: a 4×4 mosaic drawn from its name.
//
// Projects have no logo of their own, and a folder glyph says nothing about
// which one you are looking at. The mark is generated, so every project gets
// one without asking: the name hashes to two hues and a tile pattern, and the
// same name always draws the same mark.
//
// Colour is OKLCH at a fixed lightness and a moderate chroma — every mark sits
// at the same weight beside the agent logos, in light and dark themes alike,
// and none of them shouts.

const GRID = 4;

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

export type ProjectMarkCell = { x: number; y: number; tone: number };

/** The mark's cells and palette for a name. Pure, so it can be tested. */
export function projectMarkCells(name: string): { cells: ProjectMarkCell[]; palette: string[] } {
  const seed = hash(name.trim().toLowerCase() || "project");
  const next = stream(seed);
  // Olive (roughly 70°–125°) reads as mud at this lightness; hues that land
  // there move on to teal and blue, which the wheel otherwise under-serves.
  const clean = (h: number) => (h >= 70 && h < 125 ? h + 110 : h) % 360;
  const hue = clean(seed % 360);
  // A base hue and a neighbour a third of the wheel away: two colours, each in
  // a deep and a light shade. Enough to look like a mosaic, few enough to
  // stay one mark.
  const partner = clean((hue + 120 + Math.floor(next() * 60)) % 360);
  const palette = [
    `oklch(0.62 0.13 ${hue})`,
    `oklch(0.74 0.10 ${hue})`,
    `oklch(0.60 0.13 ${partner})`,
    `oklch(0.76 0.09 ${partner})`,
  ];
  const cells: ProjectMarkCell[] = [];
  const at = (x: number, y: number) => cells.find((c) => c.x === x && c.y === y)?.tone;
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      // A mosaic, not stripes: a cell rarely repeats the one to its left or
      // above it, so the pixels scatter the way tiles do.
      let tone = 0;
      for (let tries = 0; tries < 3; tries++) {
        const r = next();
        tone = r < 0.34 ? 0 : r < 0.62 ? 1 : r < 0.84 ? 2 : 3;
        if (tone !== at(x - 1, y) && tone !== at(x, y - 1)) break;
      }
      cells.push({ x, y, tone });
    }
  }
  return { cells, palette };
}

export function ProjectMark({ name, size = 14 }: { name: string; size?: number }) {
  const { cells, palette } = projectMarkCells(name);
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${GRID} ${GRID}`}
      aria-hidden="true"
      shapeRendering="crispEdges"
      style={{ borderRadius: Math.max(2, Math.round(size / 4.5)), display: "block", flexShrink: 0, overflow: "hidden" }}
    >
      {cells.map((cell) => (
        <rect
          key={`${cell.x}-${cell.y}`}
          x={cell.x}
          y={cell.y}
          width={1}
          height={1}
          fill={palette[cell.tone]}
        />
      ))}
    </svg>
  );
}
