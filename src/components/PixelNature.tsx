import { useEffect, useRef } from "react";
import type { PixelNatureOptions } from "./pixelNatureEngine";

type Props = PixelNatureOptions & { className?: string; step?: number };

/** The Welcome card's big-pixel nature film. Decorative: hidden from AT. */
export function PixelNature({ className, cell, sceneSeconds, transitionSeconds, speed, order, sequence, step = 0 }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const player = useRef<ReturnType<typeof import("./pixelNatureEngine").createPixelNature> | null>(null);
  const currentStep = useRef(step);
  useEffect(() => {
    currentStep.current = step;
    player.current?.setStep(step);
  }, [step]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    // The engine is 70 kB of scenes; it loads with the film, not at first paint.
    let cleanup: (() => void) | null = null;
    let cancelled = false;
    void import("./pixelNatureEngine").then(({ createPixelNature }) => {
      if (cancelled) return;
      const film = createPixelNature(canvas, { cell, sceneSeconds, transitionSeconds, speed, order, sequence, still: mq.matches });
      player.current = film;
      film.setStep(currentStep.current);
      film.start();
      const sync = () => film.setStill(mq.matches);
      mq.addEventListener("change", sync);
      // Don't burn frames while the window is hidden behind the workspace.
      const vis = () => (document.hidden ? film.stop() : film.start());
      document.addEventListener("visibilitychange", vis);
      cleanup = () => {
        mq.removeEventListener("change", sync);
        document.removeEventListener("visibilitychange", vis);
        player.current = null;
        film.destroy();
      };
    });
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [cell, sceneSeconds, transitionSeconds, speed, order, sequence]);

  return <canvas ref={canvasRef} className={className} aria-hidden />;
}
