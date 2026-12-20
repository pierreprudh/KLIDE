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
  return Array.from({ length: 2600 }, () => {
    const y = next() * 2 - 1;
    const lon = next() * Math.PI * 2;
    const ring = Math.sqrt(1 - y * y);
    const shell = 1 + (next() - 0.5) * 0.07;
    return {
      x: Math.cos(lon) * ring * shell,
      y: y * shell,
      z: Math.sin(lon) * ring * shell,
      size: 0.3 + Math.pow(next(), 3.6) * 1.25,
      phase: next() * Math.PI * 2,
    };
  });
})();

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

export function TripGlobe({ width, height, from, to, moving }: { width: number; height: number; from: string; to: string; moving: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const flying = useRef(moving);
  flying.current = moving;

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
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const r = 116;
    const [cx, cy] = [width / 2, height - 58];
    const a = face(-0.66, 0.04);
    const b = face(0.58, -0.22);
    const trip = (t: number) => {
      // Seen face on, lifting off the surface barely shows: the trip also
      // rises on screen, like a flight path drawn over a globe.
      const v = slerp(a, b, t, 0.2);
      return { x: cx + v.x * r, y: cy + v.y * r - Math.sin(Math.PI * t) * 58 };
    };

    let frame = 0;
    let clock = 0;
    let phase = 1;
    let last = performance.now();
    const draw = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      clock += dt;
      phase = flying.current && !still ? (phase >= 1.5 ? 0 : phase + dt * 0.6) : 1;
      ctx.clearRect(0, 0, width, height);

      // The cloud: turning on a tilted axis, each particle breathing out and in.
      const angle = clock * 0.16;
      const [ca, sa, ct, st] = [Math.cos(angle), Math.sin(angle), Math.cos(0.42), Math.sin(0.42)];
      ctx.fillStyle = ink;
      for (const p of CLOUD) {
        const breathe = 1 + Math.sin(clock * 0.9 + p.phase) * 0.018;
        const x = (p.x * ca + p.z * sa) * breathe;
        const z0 = (-p.x * sa + p.z * ca) * breathe;
        const y = p.y * ct * breathe - z0 * st;
        const z = p.y * st * breathe + z0 * ct;
        const depth = (z + 1) / 2;
        const sy = cy + y * r;
        if (sy > height + 2) continue;
        ctx.globalAlpha = 0.1 + depth * 0.5;
        ctx.beginPath();
        ctx.arc(cx + x * r, sy, p.size * (0.7 + depth * 0.45), 0, Math.PI * 2);
        ctx.fill();
      }

      // The trip: one solid arc, as far as the flight has come.
      const reach = ease(Math.min(1, phase));
      const fade = phase > 1.3 ? 1 - (phase - 1.3) / 0.2 : 1;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      // A hairline of the stage colour first, so the arc lifts off the cloud.
      for (const [colour, w, alpha] of [[stage, 5, 0.9], [ink, 1.6, 1]] as const) {
        ctx.globalAlpha = alpha * fade;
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

      ctx.font = font;
      ctx.textAlign = "center";
      for (const [t, label] of [[0, from], [1, to]] as const) {
        const p = trip(t);
        const shown = t === 0 || reach >= 1 ? fade : 0.3;
        ctx.globalAlpha = shown;
        ctx.fillStyle = stage;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 6.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = ink;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.lineWidth = 5;
        ctx.strokeStyle = stage;
        ctx.strokeText(label, p.x, p.y + 20);
        ctx.fillText(label, p.x, p.y + 20);
      }
      ctx.globalAlpha = 1;
      if (!still) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [width, height, from, to]);

  return <canvas ref={ref} style={{ width, height, display: "block" }} aria-hidden />;
}
