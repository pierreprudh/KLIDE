// Typed frontend adapter for `favicon_for` — the site icon a link wears.
//
// The fetch itself is Rust's (`src-tauri/src/favicons.rs`): it asks the site
// the link already names, never a third-party favicon service, and hands back a
// `data:` URI so the webview's CSP never has to allow a remote image.

import { invoke } from "@tauri-apps/api/core";

/**
 * The icon of the site `url` points at, as a `data:` URI.
 *
 * The two empty answers are not the same thing, and the caller caches them
 * differently (mirrors `favicon_for` in `src-tauri/src/favicons.rs`):
 *
 * - `null` — the site has no icon Klide can read. Final: asking again would
 *   only cost a request.
 * - rejects — the site could not be asked just now (offline, timed out,
 *   refused). Nothing is known about its icon, so it must not be remembered as
 *   "none".
 */
export function faviconFor(url: string): Promise<string | null> {
  return invoke<string | null>("favicon_for", { url });
}
