// DotOrb: a slowly turning sphere of fine dots, in perspective. Near dots are
// larger and darker, far ones recede into the page.
// Drawn in the theme's strongest ink, so it reads on light and dark.
import { useEffect, useRef } from "react";

type Point = { x: number; y: number; z: number };

/** Evenly spread points on a unit sphere (Fibonacci lattice). */
function lattice(count: number): Point[] {
  const golden = Math.PI * (3 - Math.sqrt(5));
  const points: Point[] = [];
  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2;
    const r = Math.sqrt(1 - y * y);
    points.push({ x: Math.cos(golden * i) * r, y, z: Math.sin(golden * i) * r });
  }
  return points;
}

export function DotOrb({ size = 220, count = 640, speed = 1 }: { size?: number; count?: number; speed?: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const turn = useRef(speed);
  turn.current = speed;

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    el.width = size * dpr;
    el.height = size * dpr;
    ctx.scale(dpr, dpr);
    const points = lattice(count);
    const ink = getComputedStyle(el).getPropertyValue("--fg-strong").trim() || "#1c1c1c";
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const tilt = 0.32;
    const [ct, st] = [Math.cos(tilt), Math.sin(tilt)];
    const radius = size * 0.46;
    const centre = size / 2;
    let angle = 0.6;
    let frame = 0;
    let last = performance.now();

    const draw = (now: number) => {
      angle += ((now - last) / 1000) * 0.18 * turn.current;
      last = now;
      const [ca, sa] = [Math.cos(angle), Math.sin(angle)];
      const projected = points.map((p) => {
        const x = p.x * ca + p.z * sa;
        const z0 = -p.x * sa + p.z * ca;
        const y = p.y * ct - z0 * st;
        const z = p.y * st + z0 * ct;
        // A gentle perspective: the near side swells a little.
        const scale = 1 / (1.9 - z * 0.45);
        return { sx: centre + x * radius * scale * 1.9, sy: centre + y * radius * scale * 1.9, depth: (z + 1) / 2 };
      });
      ctx.clearRect(0, 0, size, size);
      ctx.fillStyle = ink;
      for (const { sx, sy, depth } of projected.sort((a, b) => a.depth - b.depth)) {
        const d = depth * depth;
        ctx.globalAlpha = 0.06 + d * 0.84;
        ctx.beginPath();
        ctx.arc(sx, sy, 0.45 + d * 1.35, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      if (!still) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [size, count]);

  return <canvas ref={canvas} style={{ width: size, height: size, display: "block" }} aria-hidden />;
}
