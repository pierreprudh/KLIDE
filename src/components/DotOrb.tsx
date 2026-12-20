// DotOrb: a slowly turning sphere of dots. Near dots are larger and darker,
// far ones fade, and the far side carries faint links between neighbours.
// Drawn in the theme's strongest ink, so it reads on light and dark.
import { useEffect, useRef } from "react";

type Point = { x: number; y: number; z: number; near: number[] };

/** Evenly spread points on a unit sphere (Fibonacci lattice). */
function lattice(count: number): Point[] {
  const golden = Math.PI * (3 - Math.sqrt(5));
  const points: Point[] = [];
  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2;
    const r = Math.sqrt(1 - y * y);
    points.push({ x: Math.cos(golden * i) * r, y, z: Math.sin(golden * i) * r, near: [] });
  }
  // Two nearest neighbours each, for the far side's links.
  for (const p of points) {
    p.near = points
      .map((q, j) => ({ j, d: (p.x - q.x) ** 2 + (p.y - q.y) ** 2 + (p.z - q.z) ** 2 }))
      .sort((a, b) => a.d - b.d)
      .slice(1, 3)
      .map((n) => n.j);
  }
  return points;
}

export function DotOrb({ size = 220, count = 260, speed = 1 }: { size?: number; count?: number; speed?: number }) {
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
        return { sx: centre + x * radius, sy: centre + y * radius, depth: (z + 1) / 2 };
      });
      ctx.clearRect(0, 0, size, size);
      ctx.strokeStyle = ink;
      ctx.lineWidth = 0.5;
      points.forEach((p, i) => {
        const a = projected[i];
        if (a.depth > 0.45) return;
        for (const j of p.near) {
          const b = projected[j];
          ctx.globalAlpha = 0.14 * (1 - Math.max(a.depth, b.depth) / 0.45);
          ctx.beginPath();
          ctx.moveTo(a.sx, a.sy);
          ctx.lineTo(b.sx, b.sy);
          ctx.stroke();
        }
      });
      ctx.fillStyle = ink;
      for (const { sx, sy, depth } of projected.sort((a, b) => a.depth - b.depth)) {
        ctx.globalAlpha = 0.12 + depth * 0.78;
        ctx.beginPath();
        ctx.arc(sx, sy, 0.7 + depth * 2.1, 0, Math.PI * 2);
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
