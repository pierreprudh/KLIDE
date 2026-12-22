// The Move card's art: a sphere of fine particles with one trip across its
// face from This Mac to the machine. On Move it plays in order: particles
// gather at This Mac and ripple, the trip draws itself, then they gather and
// ripple at the machine; a soft pulse runs the line while the move finishes.
// Everything is in the theme's strongest ink.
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

type Gathered = Vec & { size: number; reach: number; from: Vec };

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
      // Where it waits, scattered in the cloud, before it gathers.
      from: (() => { const y = next() * 2 - 1, lon = next() * Math.PI * 2, ring = Math.sqrt(1 - y * y); return { x: Math.cos(lon) * ring, y, z: Math.sin(lon) * ring }; })(),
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
const smooth = (t: number) => t * t * (3 - 2 * t);
const span = (t: number, start: number, length: number) => Math.min(1, Math.max(0, (t - start) / length));

/** The choreography, in seconds from the click. */
const T = { gatherA: [0, 1.1], waveA: [0.7, 0.8], trip: [1.3, 1.5], gatherB: [2.5, 1.1], waveB: [3.2, 0.8], pulse: 3.8 } as const;
const SETTLED = 4.4;
/** Rings: one leaves the dot every RING_EVERY s, travelling RING_SPEED
 *  (radians of the sphere per second) until it fades at RING_REACH. */
const RING_EVERY = 1.5, RING_SPEED = 0.2, RING_REACH = 0.36, RING_WIDTH = 0.045;

/** The slow, quiet breath that passes over the whole sphere while work is under way, from
 *  the bottom up. One takes WAVE_SECONDS. The
 *  top follows the bottom by WAVE_COUNT of a breath, so the sphere pulses
 *  almost as one. */
const WAVE_SECONDS = 4.8, WAVE_COUNT = 0.45;
/** How far the pulse lifts the shell, as a share of its radius. */
const LIFT = 0.03;
export type TripMode = "rest" | "preparing" | "flying" | "landed" | "stopped";
/** Where a stopped trip breaks off, as a share of the route. */
const CUT = 0.42;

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
    let ink = style.getPropertyValue("--fg-strong").trim() || "#1c1c1c";
    let stage = style.getPropertyValue("--bg").trim() || "#f5f6f7";
    const font = `500 11px ${style.fontFamily}`;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");

    const r = 116;
    const [cx, cy] = [width / 2, height - 44];
    // Leaves near the left edge, lands high on the face: the path between
    // them follows the sphere's own curve, lifted just off the surface.
    const a = face(-0.8, 0.1);
    const b = face(0.42, -0.5);
    // `h` is the pulse there: the route and its points ride it with the shell.
    const trip = (t: number) => {
      const v = slerp(a, b, t, 0.14);
      const h = swell * crest(v);
      const on = r * (1 + h * LIFT);
      return { x: cx + v.x * on, y: cy + v.y * on, h };
    };
    const ends = [a, b];
    const crowds = [gather(a, 240, 11), gather(b, 240, 23)];

    let frame = 0;
    let running = false;
    let waveTime = 0;
    let swell = 0; // 0 still … 1 the wave at full height
    let clock = 0; // drives turning and breathing, slowed by `motion`
    let motion = 0; // 0 still … 1 fully alive, eased toward the mode's target
    let tl = 0; // seconds since Move, for the choreography
    let last = 0;
    let cut = 0; // how far a stopped trip is drawn, easing to CUT
    let fail = 0; // 0 … 1 through the stop: the far end fades, the rest goes quiet
    let lastReach = 0;

    const spin = (p: Vec, angle: number): Vec => {
      const [ca, sa, ct, st] = [Math.cos(angle), Math.sin(angle), Math.cos(0.42), Math.sin(0.42)];
      const x = p.x * ca + p.z * sa;
      const z0 = -p.x * sa + p.z * ca;
      return { x, y: p.y * ct - z0 * st, z: p.y * st + z0 * ct };
    };

    // Height of the wave under a point, 0 … 1. It runs straight up the
    // screen, so the near and far sides of the shell rise together and the
    // crest reads as one clean band.
    const crest = (p: Vec) => {
      if (swell === 0) return 0;
      const up = Math.acos(Math.max(-1, Math.min(1, p.y))) / Math.PI;
      const phase = waveTime / WAVE_SECONDS - up * WAVE_COUNT;
      return (1 + Math.cos(2 * Math.PI * phase)) / 2;
    };

    const render = () => {
      ctx.clearRect(0, 0, width, height);
      const angle = clock * 0.16;
      // Particles rise, grow and darken a little on the crest.
      // The route and its two points ride along; only their names stay put.
      const sizeOn = (h: number) => 1 + swell * h * 0.2;
      const inkOn = (h: number) => 1 + swell * h * 0.5;
      ctx.fillStyle = ink;
      for (const p of CLOUD) {
        const breathe = 1 + Math.sin(clock * 0.9 + p.phase) * 0.018 * motion;
        const q = spin(p, angle);
        const depth = (q.z + 1) / 2;
        const h = crest(q);
        const radius = r * breathe * (1 + swell * h * LIFT);
        const sy = cy + q.y * radius;
        if (sy > height + 2) continue;
        ctx.globalAlpha = Math.min(1, (0.06 + depth * 0.4) * inkOn(h));
        ctx.beginPath();
        ctx.arc(cx + q.x * radius, sy, p.size * sizeOn(h) * (0.7 + depth * 0.45), 0, Math.PI * 2);
        ctx.fill();
      }

      // Each place: its particles glide in from the cloud. Then the dot sends
      // out rings, one at a time; as a ring passes, each particle hops outward
      // and brightens, then settles back, like water after a drop.
      const gathered = [smooth(span(tl, ...T.gatherA)), smooth(span(tl, ...T.gatherB))];
      const strength = [span(tl, ...T.waveA), span(tl, ...T.waveB)].map((w) => smooth(w) * (0.2 + 0.8 * motion));
      const since = [tl - T.waveA[0], tl - T.waveB[0]];
      const ringFronts = (end: number) => {
        const fronts: number[] = [];
        if (since[end] <= 0 || strength[end] <= 0) return fronts;
        const latest = Math.floor(since[end] / RING_EVERY);
        for (let k = latest; k >= Math.max(0, latest - 2); k--) fronts.push((since[end] - k * RING_EVERY) * RING_SPEED);
        return fronts;
      };
      crowds.forEach((crowd, end) => {
        const g = gathered[end];
        if (g <= 0) return;
        const at = ends[end];
        const fronts = ringFronts(end);
        for (const p of crowd) {
          let hop = 0;
          for (const front of fronts) {
            if (front > RING_REACH) continue;
            const d = (p.reach - front) / RING_WIDTH;
            hop += Math.exp(-d * d) * Math.pow(1 - front / RING_REACH, 1.6);
          }
          hop *= strength[end];
          // Outward along the surface, away from the dot, and a touch off it.
          const out = { x: p.x - at.x, y: p.y - at.y, z: p.z - at.z };
          const len = Math.hypot(out.x, out.y, out.z) || 1;
          const push = hop * 0.03 / len;
          const lift = 1 + hop * 0.03;
          const tx = (p.x + out.x * push) * lift, ty = (p.y + out.y * push) * lift, tz = p.z;
          const loose = spin(p.from, angle);
          const x = loose.x + (tx - loose.x) * g;
          const y = loose.y + (ty - loose.y) * g;
          const z = loose.z + (tz - loose.z) * g;
          const sy = cy + y * r;
          if (sy > height + 2) continue;
          const h = crest({ x, y, z });
          const near = 1 - p.reach / 0.36;
          const loosely = 0.06 + ((z + 1) / 2) * 0.4;
          const together = (0.22 + hop * 0.6) * near * (0.6 + z * 0.4);
          ctx.globalAlpha = Math.min(1, (loosely + (together - loosely) * g) * inkOn(h));
          ctx.beginPath();
          ctx.arc(cx + x * r, sy, p.size * sizeOn(h) * (0.9 + hop * 0.35), 0, Math.PI * 2);
          ctx.fill();
        }
      });
      // The moment a ring leaves, its dot swells a little.
      const release = [0, 1].map((end) => {
        if (since[end] <= 0 || strength[end] <= 0) return 0;
        const age = since[end] % RING_EVERY;
        return Math.exp(-age * 5) * Math.min(1, age * 20) * strength[end];
      });

      // The trip: faint while it's only a plan, drawn solid on its turn.
      const planned = modeRef.current === "rest" || modeRef.current === "preparing";
      const stopped = modeRef.current === "stopped";
      const reach = planned ? 1 : stopped ? cut : ease(span(tl, ...T.trip));
      if (!stopped) lastReach = planned ? 0 : reach;
      const arrived = reach >= 1 && !planned && !stopped;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      const stroke = (from: number, to: number, colour: string, w: number, alpha: number) => {
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = colour;
        ctx.lineWidth = w;
        ctx.beginPath();
        const steps = 80;
        const count = Math.max(1, Math.ceil(steps * (to - from)));
        for (let i = 0; i <= count; i++) {
          const p = trip(from + (to - from) * (i / count));
          if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
        }
        ctx.stroke();
      };
      if (planned) {
        stroke(0, 1, stage, 4, 0.85);
        stroke(0, 1, ink, 1.25, 0.3 - 0.14 * swell);
        // Setup draws the line from This Mac to the machine, once per breath,
        // holds it, then lets it fade before the next one leaves.
        if (swell > 0) {
          const t = (waveTime / WAVE_SECONDS) % 1;
          const drawn = smooth(span(t, 0, 0.55));
          const alpha = 0.85 * swell * (1 - smooth(span(t, 0.75, 0.25)));
          if (drawn > 0) stroke(0, drawn, ink, 1.25, alpha);
        }
      } else if (stopped) {
        // Solid as far as it got, thinning out into a short break, and only
        // a ghost of the way it meant to go.
        const solid = Math.max(0, reach - 0.1);
        stroke(0, reach, stage, 4, 0.85);
        if (solid > 0) stroke(0, solid, ink, 1.25, 1);
        for (let i = 0; i < 6; i++) {
          const from = solid + (reach - solid) * (i / 6);
          stroke(from, from + (reach - solid) / 6 + 0.005, ink, 1.25, 1 - (i + 1) / 7);
        }
        if (reach < 0.94) stroke(Math.min(1, reach + 0.06), 1, ink, 1, 0.14 * fail);
      } else if (reach > 0) {
        stroke(0, reach, stage, 4, 0.85);
        stroke(0, reach, ink, 1.25, 1);
      }
      // While the move finishes, a soft pulse keeps running the line.
      if (modeRef.current === "flying" && tl > T.pulse) {
        const u = ((tl - T.pulse) * 0.45) % 1;
        stroke(Math.max(0, u - 0.1), u, stage, 2.6, 0.9 * Math.sin(Math.PI * u));
      }

      // The two places: a fine ring each, and the name under it.
      ctx.font = font;
      ctx.textAlign = "center";
      for (const [t, label] of [[0, from], [1, to]] as const) {
        const p = trip(t);
        ctx.globalAlpha = stopped ? (t === 0 ? 1 : 1 - 0.65 * fail) : t === 0 || arrived || planned ? 1 : 0.4;
        ctx.fillStyle = stage;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 5 + p.h * 1.1, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = ink;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 3.25 + release[t] * 1.6 + p.h * 1.1, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = ink;
        ctx.lineWidth = 5;
        ctx.strokeStyle = stage;
        const at = ends[t];
        ctx.strokeText(label, cx + at.x * r, cy + at.y * r + 20);
        ctx.fillText(label, cx + at.x * r, cy + at.y * r + 20);
      }
      ctx.globalAlpha = 1;
    };

    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const m = modeRef.current;
      // Setup has its own clock. A long installation must never skip the flight.
      const pulsing = m === "preparing" || m === "flying";
      if (pulsing) {
        waveTime += dt;
        swell += (1 - swell) * (1 - Math.exp(-dt * 3));
      } else if (swell > 0) {
        // Keep rolling while it dies down, so it never freezes mid-crest.
        waveTime += dt;
        swell *= Math.exp(-dt * 6);
        if (swell < 0.005) swell = waveTime = 0;
      }
      // Landing lets the choreography finish before everything settles.
      const playing = m === "flying" || (m === "landed" && tl < SETTLED);
      motion += ((playing ? 1 : 0) - motion) * Math.min(1, dt * 2.2);
      clock += dt * motion;
      if (m === "stopped") {
        cut += (CUT - cut) * Math.min(1, dt * 3.2);
        fail = Math.min(1, fail + dt * 1.4);
      } else if (playing) tl += dt;
      render();
      const settling = m === "stopped" && (fail < 1 || Math.abs(CUT - cut) > 0.002);
      if (pulsing || swell > 0 || playing || settling || motion > 0.01) frame = requestAnimationFrame(tick);
      else running = false;
    };
    kick.current = () => {
      const m = modeRef.current;
      const planned = m === "rest" || m === "preparing";
      if (planned) { tl = 0; motion = 0; }
      // Try again flies the whole trip again, from This Mac.
      if (m === "flying" && fail > 0) { tl = 0; lastReach = 0; }
      // A stop draws on from wherever the line was (nothing, before Move).
      if (m === "stopped" && fail === 0) cut = lastReach;
      if (m !== "stopped") fail = 0;
      if (reduced.matches) {
        cancelAnimationFrame(frame);
        running = false;
        swell = waveTime = motion = 0;
        if (m === "stopped") { cut = CUT; fail = 1; }
      }
      if (reduced.matches || (m === "landed" && !running && tl === 0)) {
        // Shown landed without the flight (or with reduced motion): the end state.
        if (!planned) tl = SETTLED + 10;
        render();
        return;
      }
      if (m !== "rest" && !running) {
        running = true;
        last = performance.now();
        frame = requestAnimationFrame(tick);
      } else if (!running) render();
    };
    render();
    kick.current();
    reduced.addEventListener("change", kick.current);
    // Repaint the mounted globe on theme changes without restarting the trip.
    const theme = new MutationObserver(() => {
      ink = style.getPropertyValue("--fg-strong").trim() || ink;
      stage = style.getPropertyValue("--bg").trim() || stage;
      render();
    });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      reduced.removeEventListener("change", kick.current);
      theme.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [width, height, from, to]);

  useEffect(() => { kick.current(); }, [mode]);

  return <canvas ref={ref} style={{ width, height, display: "block" }} aria-hidden />;
}
