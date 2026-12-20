// The Move card's art, three directions drawn in fine dots on a canvas:
// a whole globe with a route across its face, two machines with a stream of
// dots between them, and a horizon the route flies over. All of them draw in
// the theme's strongest ink, so they read on light and dark.
import { useEffect, useRef } from "react";

type Vec = { x: number; y: number; z: number };
type Draw = (ctx: CanvasRenderingContext2D, t: number, ink: string, pace: number) => void;

function fibonacci(count: number): Vec[] {
  const golden = Math.PI * (3 - Math.sqrt(5));
  return Array.from({ length: count }, (_, i) => {
    const y = 1 - (i / (count - 1)) * 2;
    const r = Math.sqrt(1 - y * y);
    return { x: Math.cos(golden * i) * r, y, z: Math.sin(golden * i) * r };
  });
}

function spin(p: Vec, angle: number, tilt: number): Vec {
  const [ca, sa, ct, st] = [Math.cos(angle), Math.sin(angle), Math.cos(tilt), Math.sin(tilt)];
  const x = p.x * ca + p.z * sa;
  const z0 = -p.x * sa + p.z * ca;
  return { x, y: p.y * ct - z0 * st, z: p.y * st + z0 * ct };
}

function slerp(a: Vec, b: Vec, t: number, lift: number): Vec {
  const omega = Math.acos(Math.min(1, a.x * b.x + a.y * b.y + a.z * b.z));
  const s = Math.sin(omega);
  const [ka, kb] = [Math.sin((1 - t) * omega) / s, Math.sin(t * omega) / s];
  const h = 1 + lift * Math.sin(Math.PI * t);
  return { x: (a.x * ka + b.x * kb) * h, y: (a.y * ka + b.y * kb) * h, z: (a.z * ka + b.z * kb) * h };
}

function dot(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, alpha: number) {
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

/** The plane: a bright head and a short trail behind it along `at`. */
function plane(ctx: CanvasRenderingContext2D, at: (t: number) => { x: number; y: number }, t: number) {
  for (let k = 9; k >= 0; k--) {
    const tk = t - k * 0.014;
    if (tk <= 0) continue;
    const p = at(tk);
    dot(ctx, p.x, p.y, k === 0 ? 2.6 : 1.8 - k * 0.12, k === 0 ? 1 : 0.5 * (1 - k / 10));
  }
}

function useCanvas(width: number, height: number, speed: number, draw: Draw) {
  const ref = useRef<HTMLCanvasElement>(null);
  const pace = useRef(speed);
  pace.current = speed;
  useEffect(() => {
    const el = ref.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    el.width = width * dpr;
    el.height = height * dpr;
    ctx.scale(dpr, dpr);
    const ink = getComputedStyle(el).getPropertyValue("--fg-strong").trim() || "#1c1c1c";
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frame = 0;
    let clock = 0;
    let last = performance.now();
    const tick = (now: number) => {
      clock += ((now - last) / 1000) * (0.6 + pace.current * 0.4);
      last = now;
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = ink;
      ctx.strokeStyle = ink;
      draw(ctx, still ? 2.4 : clock, ink, pace.current);
      ctx.globalAlpha = 1;
      if (!still) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [width, height, draw]);
  return <canvas ref={ref} style={{ width, height, display: "block", margin: "0 auto" }} aria-hidden />;
}

/* ── A. Globe: a whole stippled sphere, the route across its face ─────────── */

const GLOBE = fibonacci(1100);
const FROM: Vec = { x: -0.62, y: -0.12, z: 0.77 };
const TO: Vec = { x: 0.6, y: -0.3, z: 0.74 };

const drawGlobe: Draw = (ctx, t, _ink, pace) => {
  const [size, r] = [200, 84];
  const c = size / 2;
  for (const p of GLOBE) {
    const q = spin(p, t * 0.12, 0.35);
    if (q.z < -0.15) continue;
    const d = (q.z + 0.15) / 1.15;
    dot(ctx, c + q.x * r, c + q.y * r, 0.35 + d * 0.75, 0.08 + d * d * 0.62);
  }
  const at = (u: number) => { const v = slerp(FROM, TO, u, 0.16); return { x: c + v.x * r, y: c + v.y * r }; };
  for (let i = 1; i < 60; i++) { const p = at(i / 60); dot(ctx, p.x, p.y, 0.6, 0.35); }
  const f = (t * 0.28 * pace) % 1.3;
  if (f <= 1) plane(ctx, at, f);
  for (const [v, filled] of [[FROM, false], [TO, true]] as const) {
    const p = at(v === FROM ? 0 : 1);
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 3.2, 0, Math.PI * 2);
    if (filled) ctx.fill(); else ctx.stroke();
  }
};

export function GlobeArt({ speed = 1 }: { speed?: number }) {
  return useCanvas(200, 200, speed, drawGlobe);
}

/* ── B. Two machines: a small sphere each, a stream of dots between ───────── */

const SMALL = fibonacci(260);

const drawPair: Draw = (ctx, t, _ink, pace) => {
  const [w, h, r] = [380, 120, 34];
  const [ax, bx, y] = [70, w - 70, h / 2];
  for (const [cx, dir] of [[ax, 1], [bx, -1]] as const) {
    for (const p of SMALL) {
      const q = spin(p, t * 0.25 * dir, 0.4);
      if (q.z < -0.2) continue;
      const d = (q.z + 0.2) / 1.2;
      dot(ctx, cx + q.x * r, y + q.y * r, 0.3 + d * 0.65, 0.08 + d * d * 0.7);
    }
  }
  // The stream: evenly spaced dots drifting right, swelling mid-way.
  const [start, end] = [ax + r + 14, bx - r - 14];
  const n = 18;
  for (let i = 0; i < n; i++) {
    const u = ((i / n) + t * 0.12 * pace) % 1;
    const x = start + (end - start) * u;
    const sag = Math.sin(Math.PI * u);
    dot(ctx, x, y - sag * 10, 0.6 + sag * 1.1, 0.15 + sag * 0.75);
  }
};

export function PairArt({ speed = 1 }: { speed?: number }) {
  return useCanvas(380, 120, speed, drawPair);
}

/* ── C. Horizon: the top of a large globe, a flight arcing over it ────────── */

const HORIZON = fibonacci(5200);

const drawHorizon: Draw = (ctx, t, _ink, pace) => {
  const [w, h, r] = [380, 150, 520];
  const [cx, cy] = [w / 2, h + r - 70];
  for (const p of HORIZON) {
    const q = spin(p, t * 0.03, -1.15);
    if (q.z < 0) continue;
    const [x, y] = [cx + q.x * r, cy + q.y * r];
    if (x < -4 || x > w + 4 || y < 0 || y > h) continue;
    const edge = Math.min(1, Math.min(x, w - x) / 90) * Math.min(1, (h - y) / 40 + 0.15);
    dot(ctx, x, y, 0.35 + q.z * 0.55, (0.06 + q.z * 0.45) * edge);
  }
  const [a, b] = [{ x: 74, y: h - 44 }, { x: w - 74, y: h - 44 }];
  const at = (u: number) => ({ x: a.x + (b.x - a.x) * u, y: a.y - Math.sin(Math.PI * u) * 46 });
  for (let i = 1; i < 64; i++) { const p = at(i / 64); dot(ctx, p.x, p.y, 0.6, 0.32); }
  const f = (t * 0.26 * pace) % 1.3;
  if (f <= 1) plane(ctx, at, f);
  ctx.globalAlpha = 1;
  ctx.lineWidth = 1.25;
  ctx.beginPath(); ctx.arc(a.x, a.y, 3.2, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.arc(b.x, b.y, 3.2, 0, Math.PI * 2); ctx.fill();
};

export function HorizonArt({ speed = 1 }: { speed?: number }) {
  return useCanvas(380, 150, speed, drawHorizon);
}
