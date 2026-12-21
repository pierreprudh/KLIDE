// The provider menu (`agent/providerMenu.ts`) drawn for each picker shape:
// InlineMenu options (Focus, Watch CI), StackSideMenu stacks (the AI panel)
// and ScheduleSelect options (a schedule). Only presentation lives here — which
// rows exist and why one is quieted is decided once, in the data.

import { providerDefinition, providerName } from "../agent/providers";
import { providerRowBlockText, type ProviderMenuGroup, type ProviderMenuGroupKey, type ProviderMenuRow } from "../agent/providerMenu";
import type { ProviderId } from "../agent/types";
import { ProviderLogo } from "./ai/icons";
import type { Stack } from "./ai/StackSideMenu";
import type { MenuOption } from "./InlineMenu";
import type { ScheduleSelectOption } from "./ScheduleSelect";

/** The way out of a blocked row, where the host can offer one. */
export type ProviderRowActions = {
  /** Settings › API keys, for a hosted Provider with no key. */
  openKeySettings?: () => void;
  /** Settings › Machines, for a row a chosen Machine can't run. */
  openMachines?: () => void;
  /** The official installer window, for a missing CLI Klide can install. */
  install?: (id: ProviderId) => void;
  /** The CLI's own login, for an installed CLI that isn't signed in. */
  login?: (id: ProviderId) => void;
};

/** What clicking a blocked row does instead of selecting it, or null when it
 *  selects. `arrow` marks a way out of the menu (to Settings). */
export function providerRowResolve(
  row: ProviderMenuRow,
  actions: ProviderRowActions,
): { title: string; run: () => void; arrow: boolean } | null {
  const block = row.block;
  if (!block) return null;
  switch (block.kind) {
    case "needsKey":
      return actions.openKeySettings ? { title: `${row.name} has no API key — open Settings`, run: actions.openKeySettings, arrow: true } : null;
    case "machine":
      return actions.openMachines ? { title: `${block.why} — open Machines`, run: actions.openMachines, arrow: true } : null;
    case "notInstalled": {
      const install = actions.install;
      return block.installable && install ? { title: `Install ${row.name}`, run: () => install(row.id), arrow: true } : null;
    }
    case "signedOut": {
      const login = actions.login;
      return login ? { title: `${row.name} is installed but not signed in — click to log in`, run: () => login(row.id), arrow: false } : null;
    }
  }
}

/** InlineMenu options: one heading per group, then its rows. A row
 *  that can't run and has no way out can't be picked, and says why on hover. */
export function providerMenuOptions(groups: ProviderMenuGroup[], actions: ProviderRowActions): MenuOption[] {
  return groups.flatMap((group) => [
    { label: group.label, value: `__heading_${group.label}`, heading: true, dimmed: group.dimmed },
    ...group.rows.map((row): MenuOption => {
      const resolve = providerRowResolve(row, actions);
      const stuck = row.dimmed && !resolve;
      return {
        ...(stuck ? { disabled: true, title: providerRowBlockText(row) ?? undefined } : {}),
        label: row.name,
        value: row.id,
        icon: <ProviderLogo id={row.id} size={17} />,
        dimmed: row.dimmed,
        // No caption: the quieted row plus its ↗ already say "not set up, and
        // here's the way out". A sentence under every hosted provider would
        // turn a glance into a read.
        resolve: resolve ? { title: resolve.title, run: resolve.run, ...(resolve.arrow ? {} : { showArrow: false }) } : undefined,
      };
    }),
  ]);
}

/** The AI panel's stacks (StackSideMenu). */
export function providerMenuStacks(
  groups: ProviderMenuGroup[],
  actions: ProviderRowActions & { active: ProviderId; select: (id: ProviderId) => void },
): Stack[] {
  return groups.map((group) => ({
    label: group.label,
    rows: group.rows.map((row) => {
      const resolve = providerRowResolve(row, actions);
      const block = row.block;
      const title = !block
        ? undefined
        : block.kind === "notInstalled"
          ? `${row.name} CLI is not installed${resolve ? " — click to install" : ""}`
          : block.kind === "needsKey"
            ? `${row.name} has no API key — open Settings`
            : resolve?.title ?? providerRowBlockText(row) ?? undefined;
      return {
        id: row.id,
        label: row.name,
        icon: <ProviderLogo id={row.id} size={17} />,
        active: row.id === actions.active,
        dimmed: row.dimmed,
        leadout: block?.kind === "needsKey" && !!resolve,
        hint: block?.kind === "notInstalled" && resolve ? "Install" : block?.kind === "signedOut" && resolve ? "Log in" : undefined,
        title,
        onPick: () => (resolve ? resolve.run() : actions.select(row.id)),
      };
    }),
  }));
}

const SCHEDULE_GROUPS: { key: ProviderMenuGroupKey; name: string; description: string }[] = [
  { key: "subscription", name: "Subscriptions", description: "Uses the agent’s saved login" },
  { key: "custom-cli", name: "Custom CLIs", description: "Uses the CLI’s own login" },
  { key: "hosted", name: "API providers", description: "Uses saved API credentials" },
  { key: "local", name: "Local models", description: "Runs on this Mac" },
  { key: "routed", name: "Automatic", description: "Chooses a model for the task" },
  { key: "self-hosted", name: "Self-hosted", description: "Your configured endpoint" },
];

/** A schedule's "Subscription / provider" list. A row that can't run is
 *  offered disabled, with the reason as its caption — a saved trigger fires
 *  with nobody there to fix it. The schedule's current Provider stays
 *  selectable so an existing schedule still shows what it runs on. */
export function providerScheduleOptions(groups: ProviderMenuGroup[], current: ProviderId): ScheduleSelectOption[] {
  const options: ScheduleSelectOption[] = SCHEDULE_GROUPS.flatMap(({ key, name, description }) => {
    const group = groups.find((g) => g.key === key);
    return (group?.rows ?? []).map((row) => ({
      value: row.id,
      label: row.name,
      group: name,
      description: (row.dimmed ? providerRowBlockText(row) : null) ?? description,
      icon: <ProviderLogo id={row.id} size={18} />,
      ...(row.dimmed && row.id !== current ? { disabled: true } : {}),
    }));
  });
  if (!options.some((option) => option.value === current)) {
    options.unshift({ value: current, label: providerName(current), icon: <ProviderLogo id={current} size={18} /> });
  }
  return options;
}

/** The one-word source under a schedule's agent. */
export function agentSourceLabel(provider: ProviderId): string {
  const group = providerDefinition(provider)?.group;
  return group === "subscription" ? "Subscription" : group === "local" ? "Local model" : group === "routed" ? "Automatic" : "API provider";
}
