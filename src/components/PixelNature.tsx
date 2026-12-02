import { useEffect, useRef } from "react";
import type { PixelNatureOptions } from "./pixelNatureEngine";

type Props = PixelNatureOptions & { className?: string };

/** The Welcome card's big-pixel nature film. Decorative: hidden from AT. */
export function PixelNature({ className, cell, sceneSeconds, transitionSeconds, speed, order }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    // The engine is 70 kB of scenes; it loads with the film, not at first paint.
    let cleanup: (() => void) | null = null;
    let cancelled = false;
    void import("./pixelNatureEngine").then(({ createPixelNature }) => {
      if (cancelled) return;
      const film = createPixelNature(canvas, { cell, sceneSeconds, transitionSeconds, speed, order, still: mq.matches });
      film.start();
      const sync = () => film.setStill(mq.matches);
      mq.addEventListener("change", sync);
      // Don't burn frames while the window is hidden behind the workspace.
      const vis = () => (document.hidden ? film.stop() : film.start());
      document.addEventListener("visibilitychange", vis);
      cleanup = () => {
        mq.removeEventListener("change", sync);
        document.removeEventListener("visibilitychange", vis);
        film.destroy();
      };
    });
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [cell, sceneSeconds, transitionSeconds, speed, order]);

  return <canvas ref={canvasRef} className={className} aria-hidden />;
}
