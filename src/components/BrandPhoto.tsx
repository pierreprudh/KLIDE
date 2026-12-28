import { useSyncExternalStore } from "react";
import { THEMES } from "../theme";

function watchTheme(changed: () => void) {
  const seen = new MutationObserver(changed);
  seen.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => seen.disconnect();
}
const isDark = () => THEMES.find((theme) => theme.id === document.documentElement.dataset.theme)?.isDark ?? false;

/** The brand picture: the mark's six stones in still water. First light on
 *  light themes, moonlight on dark ones. Both are always mounted so changing
 *  theme fades between them. */
export function BrandPhoto({ className }: { className: string }) {
  const dark = useSyncExternalStore(watchTheme, isDark);
  return <div className={`klide-photo ${className}`} data-night={dark || undefined} aria-hidden="true">
    <img src="/brand/river-day.webp" alt="" draggable={false} />
    <img src="/brand/river-night.webp" alt="" draggable={false} />
  </div>;
}
