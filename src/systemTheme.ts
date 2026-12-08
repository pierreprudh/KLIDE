import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

export type SystemTheme = "light" | "dark";

/**
 * The OS-level light/dark state that Klide's "Automatic light/dark theme"
 * follows.
 *
 * WKWebView's `prefers-color-scheme` media query does not reliably track
 * macOS appearance changes — it can keep reporting `light` after the system
 * switches (e.g. at sunset with auto-switch on), which is exactly when every
 * native app around Klide goes dark. Inside Tauri the native window theme —
 * backed by `NSApp.effectiveAppearance` on macOS — is therefore authoritative;
 * the media query is only the fallback for a plain browser dev server, where
 * it behaves correctly.
 */
let nativeTheme: SystemTheme | null = null;

function mediaTheme(): SystemTheme {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** Current OS theme. Native when known (Tauri), media query otherwise. */
export function systemTheme(): SystemTheme {
  return nativeTheme ?? mediaTheme();
}

/**
 * Subscribe to OS theme changes. `cb` fires once the native theme has been
 * read on startup, and on every later change from either source. The returned
 * function unsubscribes from both.
 */
export function onSystemThemeChange(cb: (theme: SystemTheme) => void): () => void {
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const onMedia = () => {
    // While the native side has not spoken, the media query is the only source.
    if (!nativeTheme) cb(mediaTheme());
  };
  mq.addEventListener("change", onMedia);

  let disposed = false;
  let unlistenNative: (() => void) | undefined;
  if (isTauri()) {
    const win = getCurrentWindow();
    // Seed once from the native side. `null` means "unset" — keep the media
    // query as the source until a native value or event arrives.
    win
      .theme()
      .then((t) => {
        if (disposed || t == null) return;
        nativeTheme = t;
        cb(t);
      })
      .catch(() => {});
    win
      .onThemeChanged(({ payload }) => {
        nativeTheme = payload;
        cb(payload);
      })
      .then((unlisten) => {
        if (disposed) unlisten();
        else unlistenNative = unlisten;
      })
      .catch(() => {});
  }

  return () => {
    disposed = true;
    mq.removeEventListener("change", onMedia);
    unlistenNative?.();
  };
}
