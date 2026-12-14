// The provider menu for one surface, with the facts it judges rows by probed
// live: hosted keys, installed CLIs, CLI logins, self-hosted endpoints and
// custom CLIs. The rules live in `agent/providerMenu.ts`; this hook only
// gathers the facts.
//
// When the surface owns an `open` flag (the AI panel), everything is probed
// each time the menu opens. Otherwise (Focus, Watch CI, a schedule) the facts
// are probed on mount and when the window regains focus, and the surface
// calls `refresh` from its menu's `onOpen` — so a key added in Settings stops
// reading as missing the next time the menu opens, on every surface.

import { useCallback, useEffect, useMemo, useState } from "react";
import { PROVIDER_GROUPS, isDelegateProvider } from "../agent/providers";
import {
  KEYED_PROVIDER_IDS,
  providerMenu,
  type ProviderMenuFacts,
  type ProviderMenuGroup,
  type ProviderMenuMachine,
  type ProviderMenuSurface,
} from "../agent/providerMenu";
import { getCustomCliSync, refreshCustomCli, type CustomCli } from "../customCli";
import { refreshCustomProviders } from "../customProviders";
import { readProviderKeyStatus } from "../ipc/aiProviders";
import { useCustomProviders } from "./useCustomProviders";
import { useLlamaSetupMode } from "./useLlamaSetupMode";
import { useMissingDelegates, useSignedOutDelegates } from "./useMissingDelegateClis";

const BUILTIN_CLI_IDS: readonly string[] = PROVIDER_GROUPS
  .flatMap((group) => group.items)
  .filter((item) => item.available && isDelegateProvider(item.id))
  .map((item) => item.id);

/** Hosted Providers with no key Rust can resolve. A failed probe leaves the
 *  row alone rather than quieting a Provider that might work. */
async function probeKeyless(): Promise<ReadonlySet<string>> {
  const probed = await Promise.all(
    KEYED_PROVIDER_IDS.map(async (id) => {
      try {
        return (await readProviderKeyStatus(id)).hasKey ? null : id;
      } catch {
        return null;
      }
    }),
  );
  return new Set(probed.filter((id): id is NonNullable<typeof id> => !!id));
}

export type ProviderMenuState = {
  groups: ProviderMenuGroup[];
  /** Re-probe everything — call it when the menu opens. */
  refresh: () => void;
  /** Re-probe the CLIs only — after an install or login window closes. */
  refreshClis: () => void;
};

export function useProviderMenu(
  surface: ProviderMenuSurface,
  options: { open?: boolean; machine?: ProviderMenuMachine } = {},
): ProviderMenuState {
  const { open, machine } = options;
  const ownsOpen = open !== undefined;
  const custom = useCustomProviders();
  const llamaSetupMode = useLlamaSetupMode();
  const [customCli, setCustomCli] = useState<CustomCli[]>(() => getCustomCliSync());
  const [keyless, setKeyless] = useState<ReadonlySet<string>>(() => new Set());

  const cliIds = useMemo(
    () => (surface === "sideQuestion" ? [] : [...BUILTIN_CLI_IDS, ...customCli.map((cli) => cli.id)]),
    [surface, customCli],
  );
  const cliProbeActive = ownsOpen ? !!open : true;
  const { missing, installable, refresh: refreshMissing } = useMissingDelegates(cliProbeActive, cliIds);
  const { signedOut, refresh: refreshAuth } = useSignedOutDelegates(cliProbeActive, cliIds);

  const probeKeys = useCallback(() => {
    let live = true;
    void probeKeyless().then((next) => { if (live) setKeyless(next); });
    return () => { live = false; };
  }, []);
  const reloadLists = useCallback(() => {
    void refreshCustomProviders().catch(() => {});
    void refreshCustomCli().then(setCustomCli).catch(() => {});
  }, []);

  // Probe while the menu is open (a surface that owns `open`), or for as long
  // as the surface is mounted.
  const probing = ownsOpen ? !!open : true;
  useEffect(() => {
    if (!probing) return;
    reloadLists();
    const stop = probeKeys();
    const onFocus = () => { probeKeys(); };
    window.addEventListener("focus", onFocus);
    return () => {
      stop();
      window.removeEventListener("focus", onFocus);
    };
  }, [probing, probeKeys, reloadLists]);

  const refreshClis = useCallback(() => {
    refreshMissing();
    refreshAuth();
  }, [refreshMissing, refreshAuth]);
  const refresh = useCallback(() => {
    reloadLists();
    probeKeys();
    refreshClis();
  }, [reloadLists, probeKeys, refreshClis]);

  const facts: ProviderMenuFacts = useMemo(
    () => ({ custom, customCli, llamaSetupMode, keyless, missingClis: missing, installableClis: installable, signedOutClis: signedOut }),
    [custom, customCli, llamaSetupMode, keyless, missing, installable, signedOut],
  );
  const machineSetup = machine?.setup;
  const machineProvider = machine?.provider;
  const machineModel = machine?.model;
  const hasMachine = !!machine;
  const groups = useMemo(
    () => providerMenu(surface, facts, hasMachine ? { setup: machineSetup, provider: machineProvider, model: machineModel } : undefined),
    [surface, facts, hasMachine, machineSetup, machineProvider, machineModel],
  );
  return { groups, refresh, refreshClis };
}
