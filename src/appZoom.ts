// The size of the whole interface, like a browser's page zoom. macOS redraws
// the page at the new scale, so text and the terminal stay sharp.

import { isTauri } from "@tauri-apps/api/core";
import { setAppZoom } from "./ipc/appZoom";
import { getSetting, SETTINGS, setSetting, subscribeSetting } from "./settingsStore";

const STEP = 10;

export function zoomBy(direction: 1 | -1): void {
  setSetting(SETTINGS.appZoom, getSetting(SETTINGS.appZoom) + direction * STEP);
}

export function resetZoom(): void {
  setSetting(SETTINGS.appZoom, SETTINGS.appZoom.fallback());
}

async function apply(): Promise<void> {
  const factor = getSetting(SETTINGS.appZoom) / 100;
  await setAppZoom(factor);
  // The window's own buttons don't zoom. tokens.css divides by this to keep
  // the row beside them level.
  document.documentElement.style.setProperty("--window-zoom", String(factor));
}

/** Applies the saved zoom, then follows it. Called once, before the first render. */
export async function followAppZoom(): Promise<void> {
  if (!isTauri()) return;
  subscribeSetting(SETTINGS.appZoom.key, () => void apply().catch(() => {}));
  // Without it the app opens at 100%, which is still a working app.
  await apply().catch(() => {});
}
