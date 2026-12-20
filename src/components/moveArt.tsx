// The Move card's art: a sphere of fine particles, turning slowly and
// breathing a little, with one trip arcing high across its face from This Mac
// to the machine. While a move runs the trip draws itself again and again;
// otherwise it rests drawn. Everything is in the theme's strongest ink.
import { useEffect, useRef } from "react";

type Particle = { x: number; y: number; z: number; size: number; phase: number };
type Vec = { x: number; y: number; z: number };

/** A seeded stream, so the cloud looks the same every time (mulberry32). */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Particles scattered over a thin shell: mostly fine, a few larger. */
const CLOUD: Particle[] = (() => {
  const next = random(7);
  return Array.from({ length: 1100 }, () => {
    const y = next() * 2 - 1;
    const lon = next() * Math.PI * 2;
    const ring = Math.sqrt(1 - y * y);
    const shell = 1 + (next() - 0.5) * 0.07;
    return {
      x: Math.cos(lon) * ring * shell,
      y: y * shell,
      z: Math.sin(lon) * ring * shell,
      size: 0.45 + Math.pow(next(), 4) * 0.7,
      phase: next() * Math.PI * 2,
    };
  });
})();

type Gathered = Vec & { size: number; reach: number };

/** Particles gathered on the surface around `at`: dense close in, thinning out.
 *  `reach` is each one's angular distance, which the waves ride on. */
function gather(at: Vec, count: number, seed: number): Gathered[] {
  const next = random(seed);
  // Two directions along the surface at `at`.
  const helper = Math.abs(at.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
  const cross = (p: Vec, q: Vec): Vec => ({ x: p.y * q.z - p.z * q.y, y: p.z * q.x - p.x * q.z, z: p.x * q.y - p.y * q.x });
  const norm = (p: Vec) => { const l = Math.hypot(p.x, p.y, p.z); return { x: p.x / l, y: p.y / l, z: p.z / l }; };
  const u = norm(cross(at, helper));
  const v = cross(at, u);
  return Array.from({ length: count }, () => {
    const reach = Math.pow(next(), 1.4) * 0.34;
    const turn = next() * Math.PI * 2;
    const [c, s] = [Math.cos(reach), Math.sin(reach)];
    const [du, dv] = [Math.cos(turn) * s, Math.sin(turn) * s];
    return {
      x: at.x * c + u.x * du + v.x * dv,
      y: at.y * c + u.y * du + v.y * dv,
      z: at.z * c + u.z * du + v.z * dv,
      size: 0.45 + Math.pow(next(), 4) * 0.55,
      reach,
    };
  });
}

function slerp(a: Vec, b: Vec, t: number, lift: number): Vec {
  const omega = Math.acos(Math.min(1, a.x * b.x + a.y * b.y + a.z * b.z));
  const s = Math.sin(omega);
  const [ka, kb] = [Math.sin((1 - t) * omega) / s, Math.sin(t * omega) / s];
  const h = 1 + lift * Math.sin(Math.PI * t);
  return { x: (a.x * ka + b.x * kb) * h, y: (a.y * ka + b.y * kb) * h, z: (a.z * ka + b.z * kb) * h };
}

/** A point on the face of the sphere, given where it shows on screen. */
const face = (x: number, y: number): Vec => ({ x, y, z: Math.sqrt(Math.max(0, 1 - x * x - y * y)) });
const ease = (t: number) => 1 - Math.pow(1 - t, 3);

export type TripMode = "rest" | "flying" | "landed";

/** At rest the art holds still with the route drawn faintly; on Move it comes
 *  alive and the trip draws itself on a loop; once landed it settles, the
 *  route drawn whole, and stops. */
export function TripGlobe({ width, height, from, to, mode }: { width: number; height: number; from: string; to: string; mode: TripMode }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const kick = useRef<() => void>(() => {});

  useEffect(() => {
    const el = ref.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    el.width = width * dpr;
    el.height = height * dpr;
    ctx.scale(dpr, dpr);
    const style = getComputedStyle(el);
    const ink = style.getPropertyValue("--fg-strong").trim() || "#1c1c1c";
    const stage = style.getPropertyValue("--bg").trim() || "#f5f6f7";
    const font = `500 11px ${style.fontFamily}`;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const r = 116;
    const [cx, cy] = [width / 2, height - 44];
    // Leaves near the left edge, lands high on the face: the path between
    // them follows the sphere's own curve, lifted just off the surface.
    const a = face(-0.8, 0.1);
    const b = face(0.42, -0.5);
    const trip = (t: number) => {
      const v = slerp(a, b, t, 0.14);
      return { x: cx + v.x * r, y: cy + v.y * r };
    };
    const crowds = [gather(a, 240, 11), gather(b, 240, 23)];

    let frame = 0;
    let running = false;
    let clock = 0;
    let motion = 0; // 0 still … 1 fully alive, eased toward the mode's target
    let phase = 0; // the trip's progress while flying, looping past 1
    let last = 0;

    const render = () => {
      const m = modeRef.current;
      ctx.clearRect(0, 0, width, height);
      const angle = clock * 0.16;
      const [ca, sa, ct, st] = [Math.cos(angle), Math.sin(angle), Math.cos(0.42), Math.sin(0.42)];
      ctx.fillStyle = ink;
      for (const p of CLOUD) {
        const breathe = 1 + Math.sin(clock * 0.9 + p.phase) * 0.018 * motion;
        const x = (p.x * ca + p.z * sa) * breathe;
        const z0 = (-p.x * sa + p.z * ca) * breathe;
        const y = p.y * ct * breathe - z0 * st;
        const z = p.y * st * breathe + z0 * ct;
        const depth = (z + 1) / 2;
        const sy = cy + y * r;
        if (sy > height + 2) continue;
        ctx.globalAlpha = 0.06 + depth * 0.4;
        ctx.beginPath();
        ctx.arc(cx + x * r, sy, p.size * (0.7 + depth * 0.45), 0, Math.PI * 2);
        ctx.fill();
      }

      // Each end gathers particles; while alive, slow rings pass outward.
      const reach = m === "flying" ? ease(Math.min(1, phase)) : 1;
      const arrived = m === "landed" || (m === "flying" && phase >= 1);
      crowds.forEach((crowd, end) => {
        const presence = end === 0 || arrived || m === "rest" ? 1 : 0.4;
        for (const p of crowd) {
          const wave = 0.35 + (0.5 + 0.5 * Math.sin(p.reach * 30 - clock * 1.6 - end * 1.3) - 0.35) * motion;
          const lift = 1 + wave * 0.012 * motion;
          const sy = cy + p.y * lift * r;
          if (sy > height + 2) continue;
          ctx.globalAlpha = presence * (0.1 + wave * 0.6) * (1 - p.reach / 0.36) * (0.6 + p.z * 0.4);
          ctx.beginPath();
          ctx.arc(cx + p.x * lift * r, sy, p.size * (0.85 + wave * 0.25), 0, Math.PI * 2);
          ctx.fill();
        }
      });

      // The trip: faint while it's only a plan, solid once it flies.
      const fade = m === "flying" && phase > 1.3 ? 1 - (phase - 1.3) / 0.2 : 1;
      const strength = m === "rest" ? 0.35 : fade;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (const [colour, w, alpha] of [[stage, 4, 0.85], [ink, 1.25, 1]] as const) {
        ctx.globalAlpha = alpha * strength;
        ctx.strokeStyle = colour;
        ctx.lineWidth = w;
        ctx.beginPath();
        const steps = 80;
        for (let i = 0; i <= Math.round(steps * reach); i++) {
          const p = trip(i / steps);
          if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
        }
        ctx.stroke();
      }

      // The two places: a fine ring each, and the name under it.
      ctx.font = font;
      ctx.textAlign = "center";
      for (const [t, label] of [[0, from], [1, to]] as const) {
        const p = trip(t);
        ctx.globalAlpha = t === 0 || arrived || m === "rest" ? 1 : 0.4;
        ctx.fillStyle = stage;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = ink;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 3.25, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = ink;
        ctx.lineWidth = 5;
        ctx.strokeStyle = stage;
        ctx.strokeText(label, p.x, p.y + 20);
        ctx.fillText(label, p.x, p.y + 20);
      }
      ctx.globalAlpha = 1;
    };

    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const m = modeRef.current;
      motion += ((m === "flying" ? 1 : 0) - motion) * Math.min(1, dt * 2.2);
      clock += dt * motion;
      if (m === "flying") phase = phase >= 1.5 ? 0 : phase + dt * 0.6;
      render();
      if (m === "flying" || motion > 0.01) frame = requestAnimationFrame(tick);
      else running = false;
    };
    kick.current = () => {
      if (modeRef.current === "flying" && !reduced && !running) {
        running = true;
        phase = 0;
        last = performance.now();
        frame = requestAnimationFrame(tick);
      } else if (!running) render();
    };
    render();
    kick.current();
    return () => cancelAnimationFrame(frame);
  }, [width, height, from, to]);

  useEffect(() => { kick.current(); }, [mode]);

  return <canvas ref={ref} style={{ width, height, display: "block" }} aria-hidden />;
}
