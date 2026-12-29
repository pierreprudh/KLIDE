import { useEffect, useState, useSyncExternalStore } from "react";
import { THEMES } from "../theme";
import { sceneSrc, type BrandSceneId } from "./brandScenes";

/** Long enough to look at a place before the next one arrives. */
const HOLD_MS = 18_000;

function watchTheme(changed: () => void) {
  const seen = new MutationObserver(changed);
  seen.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => seen.disconnect();
}
const isDark = () => THEMES.find((theme) => theme.id === document.documentElement.dataset.theme)?.isDark ?? false;
export const useDarkTheme = () => useSyncExternalStore(watchTheme, isDark);

/** Full-bleed pictures that fade into one another. Give `step` to choose the
 *  scene; without it they move on by themselves, unless there is only one or
 *  the person asked for less motion. Decorative: hidden from assistive tech. */
export function ScenePlayer({ className, scenes, step }: { className: string; scenes: readonly BrandSceneId[]; step?: number }) {
  const dark = useDarkTheme();
  const [turn, setTurn] = useState(0);
  const src = sceneSrc(scenes[(step ?? turn) % scenes.length], dark);
  // The picture on show, and the one it is fading over.
  const [layers, setLayers] = useState<string[]>([src]);

  useEffect(() => {
    let left = false;
    const next = new Image();
    next.src = src;
    // Fade only once the new picture is ready to paint, so it never flashes empty.
    void next.decode().catch(() => {}).then(() => {
      if (!left) setLayers((now) => (now[now.length - 1] === src ? now : [now[now.length - 1], src]));
    });
    return () => { left = true; };
  }, [src]);

  useEffect(() => {
    if (step !== undefined || scenes.length < 2) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const timer = window.setInterval(() => { if (!document.hidden) setTurn((now) => now + 1); }, HOLD_MS);
    return () => window.clearInterval(timer);
  }, [step, scenes]);

  return <div className={`klide-scenes ${className}`} aria-hidden="true">
    {layers.map((layer) => <img key={layer} src={layer} alt="" draggable={false} />)}
  </div>;
}
