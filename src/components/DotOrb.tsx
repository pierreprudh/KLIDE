// DotOrb: a dotted globe with a flight route between two places on it.
// The globe sways gently so the route stays in view; a small plane dot flies
// the arc on a loop, faster while a move runs. Drawn in the theme's strongest
// ink, so it reads on light and dark.
import { useEffect, useRef } from "react";

type Vec = { x: number; y: number; z: number };

/** A dotted globe: rings of latitude, dots spaced evenly along each ring. */
function lattice(rings: number): Vec[] {
  const points: Vec[] = [];
  for (let i = 1; i < rings; i++) {
    const lat = -Math.PI / 2 + (i / rings) * Math.PI;
    const around = Math.max(1, Math.round(rings * 2 * Math.cos(lat)));
    for (let j = 0; j < around; j++) {
      const lon = (j / around) * Math.PI * 2 + (i % 2) * (Math.PI / around);
      points.push({ x: Math.cos(lat) * Math.sin(lon), y: Math.sin(lat), z: Math.cos(lat) * Math.cos(lon) });
    }
  }
  return points;
}

/** A place on the globe; negative latitude sits on the upper half on screen. */
function place(lat: number, lon: number): Vec {
  return { x: Math.cos(lat) * Math.sin(lon), y: Math.sin(lat), z: Math.cos(lat) * Math.cos(lon) };
}

/** Along the great circle from a to b, lifted off the surface mid-flight. */
function along(a: Vec, b: Vec, t: number): Vec {
  const dot = a.x * b.x + a.y * b.y + a.z * b.z;
  const omega = Math.acos(Math.min(1, Math.max(-1, dot)));
  const s = Math.sin(omega);
  const [ka, kb] = [Math.sin((1 - t) * omega) / s, Math.sin(t * omega) / s];
  const lift = 1 + 0.07 * Math.sin(Math.PI * t);
  return { x: (a.x * ka + b.x * kb) * lift, y: (a.y * ka + b.y * kb) * lift, z: (a.z * ka + b.z * kb) * lift };
}

export type DotOrbRoute = { from: string; to: string };

export function DotOrb({ size = 220, count = 14, speed = 1, route }: { size?: number; count?: number; speed?: number; route?: DotOrbRoute }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const pace = useRef(speed);
  pace.current = speed;

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    el.width = size * dpr;
    el.height = size * dpr;
    ctx.scale(dpr, dpr);
    const points = lattice(count);
    const style = getComputedStyle(el);
    const ink = style.getPropertyValue("--fg-strong").trim() || "#1c1c1c";
    const subtle = style.getPropertyValue("--fg-subtle").trim() || ink;
    const font = `500 11px ${style.fontFamily}`;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const [ct, st] = [Math.cos(0.3), Math.sin(0.3)];
    const radius = size * 0.44;
    const centre = size / 2;
    const from = place(-0.3, -0.52);
    const to = place(-0.3, 0.52);
    let flight = 0.35;
    let frame = 0;
    const start = performance.now();
    let last = start;

    const project = (p: Vec, angle: number) => {
      const [ca, sa] = [Math.cos(angle), Math.sin(angle)];
      const x = p.x * ca + p.z * sa;
      const z0 = -p.x * sa + p.z * ca;
      const y = p.y * ct - z0 * st;
      const z = p.y * st + z0 * ct;
      const scale = 1.9 / (1.9 - z * 0.45);
      return { sx: centre + x * radius * scale, sy: centre + y * radius * scale, depth: (Math.min(1, z) + 1) / 2 };
    };

    const draw = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      // Sway rather than spin: the route never turns away.
      const angle = 0.28 * Math.sin((now - start) / 1000 * 0.22);
      flight = still ? 1 : (flight + dt * 0.32 * pace.current) % 1.25;
      ctx.clearRect(0, 0, size, size);

      const clear = route ? [from, to].map((spot) => project(spot, angle)) : [];
      ctx.fillStyle = ink;
      for (const { sx, sy, depth } of points.map((p) => project(p, angle)).sort((a, b) => a.depth - b.depth)) {
        if (clear.some((c) => Math.abs(sx - c.sx) < 34 && sy - c.sy > -9 && sy - c.sy < 26)) continue;
        const d = depth * depth;
        ctx.globalAlpha = 0.04 + d * 0.32;
        ctx.beginPath();
        ctx.arc(sx, sy, 0.6 + d * 0.9, 0, Math.PI * 2);
        ctx.fill();
      }

      if (route) {
        // The route: a fine dotted arc, then the plane and a short fading trail.
        const steps = 44;
        for (let i = 1; i < steps; i++) {
          const p = project(along(from, to, i / steps), angle);
          ctx.globalAlpha = 0.28;
          ctx.beginPath();
          ctx.arc(p.sx, p.sy, 0.8, 0, Math.PI * 2);
          ctx.fill();
        }
        const t = Math.min(1, flight);
        for (let k = 0; k < 10; k++) {
          const tk = t - k * 0.012;
          if (tk <= 0) break;
          const p = project(along(from, to, tk), angle);
          ctx.globalAlpha = (1 - k / 10) * (flight > 1 ? 1 - (flight - 1) * 4 : 1);
          ctx.beginPath();
          ctx.arc(p.sx, p.sy, k === 0 ? 3 : 2.2 - k * 0.16, 0, Math.PI * 2);
          ctx.fill();
        }
        // The two places: a ring for where it leaves, a filled one for where it lands.
        ctx.font = font;
        ctx.textAlign = "center";
        for (const [spot, label, landing] of [[from, route.from, false], [to, route.to, true]] as const) {
          const p = project(spot, angle);
          ctx.globalAlpha = 1;
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = ink;
          ctx.fillStyle = landing ? ink : style.getPropertyValue("--bg").trim() || "#fff";
          ctx.beginPath();
          ctx.arc(p.sx, p.sy, 4, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = landing ? ink : subtle;
          ctx.fillText(label, p.sx, p.sy + 18);
          ctx.fillStyle = ink;
        }
      }
      ctx.globalAlpha = 1;
      if (!still) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [size, count, route?.from, route?.to]);

  return <canvas ref={canvas} style={{ width: size, height: size, display: "block" }} aria-hidden />;
}
