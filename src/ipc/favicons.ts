// Typed frontend adapter for `favicon_for` — the site icon a link wears.
//
// The fetch itself is Rust's (`src-tauri/src/favicons.rs`): it asks the site
// the link already names, never a third-party favicon service, and hands back a
// `data:` URI so the webview's CSP never has to allow a remote image.

import { invoke } from "@tauri-apps/api/core";

/**
 * The icon of the site `url` points at, as a `data:` URI.
 *
 * `null` when the site has no icon Klide can read. That is a state, not a
 * failure: the link keeps the neutral globe and nothing is reported to the
 * conversation.
 */
export function faviconFor(url: string): Promise<string | null> {
  return invoke<string | null>("favicon_for", { url });
}
