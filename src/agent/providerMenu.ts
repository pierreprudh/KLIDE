// The agent/provider menu, as data — one answer for every surface that lets a
// human pick a Provider (the AI panel, Focus, a schedule, Watch CI, a side
// question): which rows it offers, in which groups, and why a row can't run
// yet. Each surface only *renders* this (`components/providerMenuViews.tsx`);
// none builds its own list. Before this module there were three builders, and
// they drifted: Focus and Watch CI lost Custom CLIs, only the panel knew about
// signed-out CLIs, and a schedule could be saved against a Provider with no key.
//
// Pure — no React, no IPC. The facts it judges by (keys, installed CLIs,
// logins) are probed by `hooks/useProviderMenu.ts`.

import type { ProviderId } from "./types";
import { PROVIDER_GROUPS, isDelegateProvider, providerNeedsApiKey, type ProviderGroupId } from "./providers";
import { isCustomProvider } from "../customProviders";
import { isSelectedLlamaProvider, type LlamaSetupMode } from "../hooks/useLlamaSetupMode";
import { isRemoteProvider } from "../ipc/machines";
import { remoteRunBlocked, type RemoteBlock } from "../machineReadiness";

/** Where the menu is shown. A side question can't host a CLI session (it is a
 *  quick aside on the parent's thread); a schedule and Watch CI run with
 *  nobody watching, so a fix that needs a click (a CLI login) can't happen
 *  at run time and the row is quieted there. Tidy up is watched, but its menu
 *  offers no CLI login either, so a signed-out CLI is quieted there too. */
export type ProviderMenuSurface = "panel" | "focus" | "schedule" | "ciWatch" | "sideQuestion" | "tidy";

/** Why a row can't run as things stand. */
export type ProviderRowBlock =
  /** A hosted API with no key Rust can resolve. */
  | { kind: "needsKey" }
  /** A CLI that isn't installed; `installable` when Klide has its official installer. */
  | { kind: "notInstalled"; installable: boolean }
  /** A CLI installed but not signed in. */
  | { kind: "signedOut" }
  /** A Machine is chosen and its last check says this can't run there. */
  | { kind: "machine"; why: string; fix: RemoteBlock["fix"] };

export type ProviderMenuRow = {
  id: ProviderId;
  name: string;
  block: ProviderRowBlock | null;
  /** Quieted: it exists but can't run yet. A signed-out CLI stays bright on
   *  surfaces where the login is one click away (panel, Focus). */
  dimmed: boolean;
};

/** `custom-cli` and `self-hosted` are the user's own rows, grouped apart from
 *  the catalog's four groups. */
export type ProviderMenuGroupKey = ProviderGroupId | "custom-cli" | "self-hosted";

export type ProviderMenuGroup = {
  key: ProviderMenuGroupKey;
  label: string;
  rows: ProviderMenuRow[];
  /** Every row is quieted, so the group's eyebrow is too. */
  dimmed: boolean;
};

export type ProviderMenuFacts = {
  /** Self-hosted endpoints (Settings › API keys). */
  custom: readonly { id: string; label: string }[];
  /** User-defined CLIs (Settings › Coding agents). */
  customCli: readonly { id: string; label: string }[];
  llamaSetupMode: LlamaSetupMode;
  /** Hosted Providers whose key status came back "no key". */
  keyless: ReadonlySet<string>;
  /** CLIs confirmed not installed, and which of those Klide can install. */
  missingClis: ReadonlySet<string>;
  installableClis: ReadonlySet<string>;
  /** CLIs installed but not signed in. */
  signedOutClis: ReadonlySet<string>;
};

/** A Machine other than this Mac: rows are judged by its last check through
 *  the one rule Move and a remote start use (`remoteRunBlocked`). `provider`
 *  + `model` are the composer's — a routed model runs its CLI on a key, not
 *  the CLI's login — and only apply to that provider's own row. */
export type ProviderMenuMachine = {
  setup: Parameters<typeof remoteRunBlocked>[0];
  provider?: string;
  model?: string | null;
};

const CATALOG_KEYS: Record<string, ProviderGroupId> = {
  Routed: "routed",
  Local: "local",
  Subscription: "subscription",
  API: "hosted",
};

/** Hosted Providers in the catalog — the rows worth probing for a key. */
export const KEYED_PROVIDER_IDS: readonly ProviderId[] = PROVIDER_GROUPS
  .flatMap((group) => group.items)
  .filter((item) => item.available && providerNeedsApiKey(item.id))
  .map((item) => item.id);

/** Whether a surface offers rows that run as a CLI session. */
function offersClis(surface: ProviderMenuSurface): boolean {
  return surface !== "sideQuestion";
}

/** Surfaces whose menu wires the CLI's own login, so a signed-out CLI stays
 *  bright: the login is one click away. Everywhere else — a schedule or
 *  Watch CI with nobody watching, Tidy up with no login action — it is quieted. */
function loginOneClickAway(surface: ProviderMenuSurface): boolean {
  return surface === "panel" || surface === "focus";
}

function blockFor(id: ProviderId, facts: ProviderMenuFacts, machine: ProviderMenuMachine | undefined): ProviderRowBlock | null {
  if (machine) {
    const remote = remoteRunBlocked(machine.setup, id, id === machine.provider ? machine.model : undefined);
    return remote ? { kind: "machine", why: remote.why, fix: remote.fix } : null;
  }
  if (isDelegateProvider(id)) {
    // A CLI authenticates through its own login, so "no API key" is never a
    // statement about it — only installation and that login are.
    if (facts.missingClis.has(id)) return { kind: "notInstalled", installable: facts.installableClis.has(id) };
    if (facts.signedOutClis.has(id)) return { kind: "signedOut" };
    return null;
  }
  // A self-hosted endpoint may need no auth at all, and the ones that do
  // resolve a `${VAR}` reference outside the keychain — "no key" there is not
  // the signal it is for a hosted API.
  if (!isCustomProvider(id) && facts.keyless.has(id)) return { kind: "needsKey" };
  return null;
}

/** The menu for one surface: groups in display order, each with its rows. */
export function providerMenu(
  surface: ProviderMenuSurface,
  facts: ProviderMenuFacts,
  machine?: ProviderMenuMachine,
): ProviderMenuGroup[] {
  const groups: { key: ProviderMenuGroupKey; label: string; items: { id: ProviderId; name: string }[] }[] =
    PROVIDER_GROUPS.map((group) => ({
      key: CATALOG_KEYS[group.label],
      label: group.label,
      items: group.items.filter((item) => item.available),
    }));
  if (offersClis(surface) && facts.customCli.length > 0) {
    // Just ahead of the built-in CLIs, where the panel has always put them.
    groups.splice(2, 0, {
      key: "custom-cli",
      label: "Custom CLIs",
      items: facts.customCli.map((c) => ({ id: c.id as ProviderId, name: c.label })),
    });
  }
  if (facts.custom.length > 0) {
    groups.push({
      key: "self-hosted",
      label: "Self-hosted",
      items: facts.custom.map((c) => ({ id: c.id as ProviderId, name: c.label })),
    });
  }

  return groups.flatMap((group) => {
    const items = group.items.filter((item) =>
      isSelectedLlamaProvider(item.id, facts.llamaSetupMode) &&
      (offersClis(surface) || !isDelegateProvider(item.id)) &&
      (!machine || isRemoteProvider(item.id)));
    if (items.length === 0) return [];
    const rows = items.map((item): ProviderMenuRow => {
      const block = blockFor(item.id, facts, machine);
      const dimmed = !!block && (block.kind !== "signedOut" || !loginOneClickAway(surface));
      return { id: item.id, name: item.name, block, dimmed };
    });
    // A missing CLI sinks to the bottom of its group.
    rows.sort((a, b) => Number(a.block?.kind === "notInstalled") - Number(b.block?.kind === "notInstalled"));
    return [{ key: group.key, label: group.label, rows, dimmed: rows.every((row) => row.dimmed) }];
  });
}

/** One sentence for a blocked row — a tooltip, or a schedule row's caption. */
export function providerRowBlockText(row: Pick<ProviderMenuRow, "name" | "block">): string | null {
  const { block, name } = row;
  if (!block) return null;
  switch (block.kind) {
    case "needsKey":
      return `${name} has no API key`;
    case "notInstalled":
      return `${name} CLI is not installed`;
    case "signedOut":
      return `${name} is installed but not signed in`;
    case "machine":
      return block.why;
  }
}
