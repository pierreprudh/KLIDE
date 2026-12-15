// Which site a link leads to, and the icon it wears once Klide has fetched it.
//
// One icon per host, asked for once: a conversation that names the same site
// five times makes one request and paints five identical marks. The answer is
// kept for the life of the session — an icon is a fact about a site, not about
// a message — and the Rust side keeps the bytes on disk for a month, so a
// thread reopened tomorrow does not reach the network at all.
//
// A host the site had nothing for is remembered too, as "nothing": otherwise
// every re-render of a message would ask again, and streaming re-renders a
// message many times a second. A request that *failed* is the one case worth
// retrying, and only after a while.

import { isTauri } from "@tauri-apps/api/core";
import { faviconFor } from "./ipc/favicons";

/** A host answered "no icon" — final for this session. */
const missing = new Set<string>();
/** Host → its icon, as a `data:` URI. */
const icons = new Map<string, string>();
/** Host → when a failed request may be tried again. */
const cooling = new Map<string, number>();
/** Hosts with a request in the air. */
const pending = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

/** How long a failed fetch is left alone before a later mount tries again. */
const RETRY_AFTER_MS = 60_000;

/**
 * The host a link names, or `null` when it names no website worth asking about.
 *
 * Covers the cases the renderer must decide before it asks — a scheme, a bare
 * name, a machine-local address. It is not a strict copy of
 * `favicons::host_of`: the backend also refuses labels that are too long or
 * carry characters a DNS name cannot, and its answer is the one that counts.
 * Repeating those rules here would be a second implementation to keep in step,
 * so this one is deliberately the looser of the two.
 */
export function siteHostOf(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || host === "localhost") return null;
  if (host.endsWith(".local") || host.endsWith(".localhost")) return null;
  // An address literal is this machine or a number nobody recognises.
  if (/^\d+$/.test(host.split(".").pop() ?? "")) return null;
  return host;
}

function announce() {
  version += 1;
  for (const listener of listeners) listener();
}

/** Re-render on the next icon that lands. */
export function subscribeSiteIcons(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** A changing number that marks each icon arrived. */
export function siteIconVersion(): number {
  return version;
}

/** The icon already known for `host`, or `null` while it is unknown or absent. */
export function cachedSiteIcon(host: string): string | null {
  return icons.get(host) ?? null;
}

/** Whether `host` has been asked and had nothing to give. */
export function siteHasNoIcon(host: string): boolean {
  return missing.has(host);
}

/**
 * Ask for `host`'s icon, once per session. Safe to call from render: it is a
 * no-op while a request is in the air, once one has answered, and while a
 * failed one is cooling off.
 */
export function ensureSiteIcon(host: string): void {
  if (icons.has(host) || missing.has(host) || pending.has(host)) return;
  // Outside the app (the specs, a plain browser tab) there is no backend to
  // ask, and a rejected `invoke` would only be caught and quietened here.
  if (!isTauri()) return;
  const until = cooling.get(host);
  if (until !== undefined && Date.now() < until) return;
  pending.add(host);
  void faviconFor(`https://${host}/`)
    .then((uri) => {
      // Anything that is not an image is no better than no icon: the backend
      // already refuses those, and this keeps a bad cache file from becoming a
      // broken image.
      if (uri && uri.startsWith("data:image/")) icons.set(host, uri);
      else missing.add(host);
      cooling.delete(host);
    })
    .catch(() => {
      // The backend could not ask the site — offline, a timeout, a refusal.
      // That says nothing about whether the site has an icon, so the question
      // stays open: a later mount may try again, though not immediately.
      cooling.set(host, Date.now() + RETRY_AFTER_MS);
    })
    .finally(() => {
      pending.delete(host);
      announce();
    });
}

/** Forget every icon — for a spec that needs a clean cache. */
export function resetSiteIcons(): void {
  missing.clear();
  icons.clear();
  cooling.clear();
  pending.clear();
  version = 0;
}
