// API keys + balance — keychain-backed provider keys, per-provider budget
// donuts, the credits meter and top-up affordances. Extracted from
// SettingsPanel.tsx.

import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  addProviderKey,
  listProviderKeys,
  listProviderModels,
  readProviderEndpoint,
  readProviderKeyStatus,
  setProviderEndpointValue,
  removeProviderKey,
  setMainProviderKey,
  type EndpointVarStatus,
  type ProviderKeys,
  type ProviderKeyStatus,
  type SavedKey,
} from "../../ipc/aiProviders";
import { DotGridLoader, ProviderLogo, providerChartColor } from "../ai/icons";
import type { ProviderId } from "../../agent/types";
import { hostedProviderRows, providerEndpointVars, providerRow } from "../../agent/providerCatalog";
import { notify } from "../../toast";
import { errMessage } from "../../errors";
import { confirmAction } from "../../confirmAction";
import { ProviderWordmark } from "./providerWordmarks";
import { fetchAgentRunsCached, peekAgentRunsCache, type Run } from "../../runs";
import { GhostButton, LinkButton, Panel, PencilIcon, Row, StatusText } from "./controls";
import { DonutChart, UsageHistogram, formatUsd, runCost } from "./stats";
import { GAP } from "../../gap";

// API providers whose keys live in the OS keychain (managed from the API tab):
// the registry's hosted rows, each carrying the env var its key may also come
// from and the shape of a key (`KeySource::Hosted` in providers.rs).
export const API_KEY_PROVIDERS: {
  id: string;
  title: string;
  envVar: string;
  placeholder: string;
}[] = hostedProviderRows().map((row) => ({
  id: row.id,
  title: row.label,
  envVar: row.keyEnv,
  placeholder: row.keyPlaceholder ?? "",
}));

export type KeyStatus = ProviderKeyStatus;

// Live prepaid balance, USD. `null` fields where the provider only reports
// usage (no cap). The whole object is null for providers that don't expose a
// balance over the API — today only OpenRouter does.
export type ProviderCredits = { total: number | null; used: number | null; remaining: number | null };

// The one explanation of the two ways in, said above the rows instead of
// under each of them.
export function ApiKeyIntro() {
  return (
    <p className="klide-row-description" style={{ margin: "0 0 12px" }}>
      Paste a key to keep it in your macOS Keychain, or pick Env ref to point at a
      variable in ~/.klide/.env — outside every project, so no agent working in
      one can read it, and no key is stored in the app.
    </p>
  );
}

// One provider's key control. A provider can hold several saved keys
// (provider_keys.rs) but only its main one is used; the row shows that key's
// status, and on hover offers Add key / Edit / Clear. A key's value never
// lives in React state once saved — only its label and status.
export function ApiKeyRow({
  id,
  title,
  envVar,
  placeholder,
  workspaceRoot = null,
  onChange,
}: {
  id: string;
  title: string;
  envVar: string;
  placeholder: string;
  // The open folder: a `${VAR}` reference resolves from its `.env` first.
  workspaceRoot?: string | null;
  onChange?: (provider: string) => void;
}) {
  const [status, setStatus] = useState<KeyStatus>({ hasKey: false, source: "none" });
  const [saved, setSaved] = useState<ProviderKeys>({ keys: [], main: null });
  const [value, setValue] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Post-save validation: "Saved" only means persisted, not that the key works.
  // We probe the provider's model list (the cheapest authenticated call) so a
  // bad key surfaces here, not silently at the first chat turn.
  const [verify, setVerify] = useState<"idle" | "checking" | "ok" | "fail">("idle");
  // Two ways to supply the key: "paste" → macOS Keychain (classic), or "ref"
  // → a `${VAR}` reference resolved from .env (same as self-hosted endpoints).
  const [method, setMethod] = useState<"paste" | "ref">("paste");
  // A provider with a working key shows only its status. "edit" changes the
  // main key in place; "add" saves another key beside it.
  const [form, setForm] = useState<"edit" | "add" | null>(null);
  const [showKeys, setShowKeys] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [next, keys] = await Promise.all([readProviderKeyStatus(id, workspaceRoot), listProviderKeys(id)]);
      setStatus(next);
      setSaved(keys);
      // Reflect the saved method so reopening Settings shows how it's wired.
      if (next.source === "reference") setMethod("ref");
      else if (next.source === "keychain") setMethod("paste");
    } catch {
      setStatus({ hasKey: false, source: "none" });
    }
  }, [id, workspaceRoot]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // In "Env ref" the field's placeholder is the conventional reference, so an
  // empty Save takes it rather than doing nothing.
  const suggestedRef = `\${${envVar}}`;
  const keyCommand = providerRow(id)?.keyCommand ?? null;
  const endpointVars = providerEndpointVars(id);
  const mainKey = saved.keys.find((k) => k.id === saved.main) ?? null;

  // The main key changed: check it against the live provider before claiming
  // it works.
  async function verifyMain() {
    setVerify("checking");
    try {
      const models = await listProviderModels(id);
      if (models.length > 0) {
        setVerify("ok");
        notify(`${title} key verified`, { tone: "success" });
      } else {
        setVerify("fail");
        notify(`${title} key saved, but the provider returned no models — double-check it.`, { tone: "warn" });
      }
    } catch (e) {
      setVerify("fail");
      setError(`Saved, but couldn't verify: ${errMessage(e)}`);
      notify(`${title} key saved, but verification failed — it may be invalid.`, { tone: "warn" });
    }
  }

  async function save() {
    const submitted = value.trim() || (method === "ref" ? suggestedRef : "");
    if (!submitted || busy) return;
    // A key pasted while the toggle sits on "Env ref" is the common slip when
    // a stale reference pre-selected that segment; name the way out instead
    // of relaying the Rust rejection.
    if (method === "ref" && !submitted.startsWith("$")) {
      setError(`That looks like a key, not a \${VAR} reference — switch to Paste to store it in the Keychain.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const before = saved.main;
      const next = await addProviderKey(id, {
        label: form === "add" ? label : undefined,
        ...(method === "ref" ? { reference: submitted } : { key: submitted }),
        // Edit swaps the main key; Add keeps the current one in use (the
        // first key a provider gets is main either way).
        makeMain: form !== "add",
        replaces: form === "edit" ? before ?? undefined : undefined,
      });
      setValue("");
      setLabel("");
      if (form === "add" && next.keys.length > 1) setShowKeys(true);
      setForm(null);
      await refresh();
      if (next.main !== before || form !== "add") {
        onChange?.(id);
        await verifyMain();
      }
    } catch (e) {
      setError(errMessage(e));
      notify(`Couldn't save ${title} key: ${errMessage(e)}`, { tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  // Run one key action, then re-read the row. "used" means a key went into the
  // main slot (check it); "emptied" means the slot was cleared.
  async function act(work: () => Promise<unknown>, effect: "used" | "emptied" | null) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
      setVerify("idle");
      setForm(null);
      await refresh();
      if (effect) onChange?.(id);
      if (effect === "used") await verifyMain();
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function clear() {
    const others = saved.keys.length - (mainKey ? 1 : 0);
    const message = others > 0
      ? `${title} stops working until you pick another saved key.`
      : `You'll need to re-enter it to use ${title} again.`;
    const which = others > 0 ? mainKey?.label ?? "the main key" : `the ${title} key`;
    if (!(await confirmAction(message, { title: `Remove ${which}?`, action: "Remove" }))) return;
    void act(async () => {
      if (mainKey) return removeProviderKey(id, mainKey.id);
      // A key from before saved keys existed: clear whichever method holds it.
      await invoke(status.source === "reference" ? "ai_clear_provider_key_reference" : "ai_clear_provider_key", { provider: id });
    }, "emptied");
  }

  function useKey(key: SavedKey) {
    void act(() => setMainProviderKey(id, key.id), "used");
  }

  async function removeKey(key: SavedKey) {
    if (!(await confirmAction("The saved key is deleted from this Mac.", { title: `Remove ${key.label} from ${title}?`, action: "Remove" }))) return;
    void act(() => removeProviderKey(id, key.id), key.id === saved.main ? "emptied" : null);
  }

  const statusText =
    verify === "checking" ? (
      <StatusText tone="idle">Checking…</StatusText>
    ) : verify === "ok" ? (
      <StatusText tone="ok">Verified</StatusText>
    ) : verify === "fail" ? (
      <StatusText tone="warn">Unverified</StatusText>
    ) : status.source === "keychain" ? (
      <StatusText tone="ok">Saved</StatusText>
    ) : status.source === "reference" ? (
      status.hasKey ? (
        <StatusText tone="ok">Linked</StatusText>
      ) : (
        <StatusText tone="warn">Unresolved</StatusText>
      )
    ) : status.source === "env" ? (
      <StatusText tone="warn">From env</StatusText>
    ) : status.source === "cli" ? (
      <StatusText tone="ok">From OpenCode</StatusText>
    ) : status.source === "command" ? (
      <StatusText tone="ok">Via {keyCommand?.split(" ")[0] ?? "command"}</StatusText>
    ) : (
      <StatusText tone="idle">Not set</StatusText>
    );

  // Only a state that asks for something gets a line; how Paste and Env ref
  // work is said once above the list (ApiKeyIntro), not on every row. With
  // several keys saved, the line names the one in use.
  const others = saved.keys.length - (mainKey ? 1 : 0);
  const description = error
    ? error
    : status.source === "reference" && !status.hasKey
    ? workspaceRoot
      ? `${mainKey?.reference ?? "The variable"} isn't in this project's .env or ~/.klide/.env.`
      : `No project is open, and ~/.klide/.env doesn't have ${mainKey?.reference ?? "the variable"}.`
    : status.source === "env"
    ? `Using ${envVar} from the environment. Edit to move it into the Keychain (survives a packaged build).`
    : status.source === "cli"
    ? "Using the key OpenCode saved on this Mac. Edit to use another one."
    : status.source === "command"
    ? `No key saved — each request asks \`${keyCommand}\` for a token.`
    : saved.keys.length > 1
    ? mainKey
      ? `Using ${mainKey.label}${GAP}${others} more saved`
      : `${saved.keys.length} keys saved, none in use`
    : "";

  const canClear = status.source === "keychain" || status.source === "reference";
  // A configured key collapses to its status — an unresolved reference too,
  // its line says what's missing. Only an error keeps the form open.
  const collapsed = status.source !== "none" && form === null && !error;
  const listOpen = saved.keys.length > 1 && (showKeys || !status.hasKey);

  function openForm(next: "edit" | "add") {
    // Edit reopens the key as it's wired: a reference can be shown, a Keychain
    // value never is, so that one starts an empty paste. Add starts empty.
    const asRef = next === "edit" && status.source === "reference";
    setMethod(asRef ? "ref" : "paste");
    setValue(asRef ? mainKey?.reference ?? suggestedRef : "");
    setLabel("");
    setVerify("idle");
    setError(null);
    setForm(next);
  }

  function cancelForm() {
    setForm(null);
    setValue("");
    setLabel("");
    setError(null);
    setMethod(status.source === "reference" ? "ref" : "paste");
  }

  return (
    <Row
      title={title}
      titleContent={<ProviderWordmark id={id} label={title} />}
      description={description}
      leading={<ProviderLogo id={id as ProviderId} size={24} />}
      footer={
        listOpen || endpointVars.length > 0 ? (
          <>
            {endpointVars.length > 0 && (
              <EndpointFields provider={id} title={title} workspaceRoot={workspaceRoot} onChange={() => onChange?.(id)} />
            )}
            {listOpen && (
              <SavedKeyList keys={saved.keys} main={saved.main} busy={busy} onUse={useKey} onRemove={removeKey} />
            )}
          </>
        ) : undefined
      }
      control={
        collapsed ? (
          <div className="klide-key-collapsed">
            <div className="klide-key-actions">
              {saved.keys.length > 1 && (
                <GhostButton onClick={() => setShowKeys((open) => !open)}>
                  {showKeys ? "Hide keys" : "Keys"}
                </GhostButton>
              )}
              <GhostButton onClick={() => openForm("add")}>Add key</GhostButton>
              <GhostButton onClick={() => openForm("edit")}>Edit</GhostButton>
              {canClear && <GhostButton onClick={clear}>Clear</GhostButton>}
            </div>
            {statusText}
          </div>
        ) : (
        // Fixed columns so every provider's status, toggle, field and buttons
        // line up down the list, whatever its state. Adding a key trades the
        // status column for the new key's name.
        <div
          style={{
            display: "grid",
            gridTemplateColumns: `${form === "add" ? "96px" : "64px"} auto minmax(0, 1fr) auto auto`,
            alignItems: "center",
            gap: 8,
            width: 480,
          }}
        >
          {form === "add" ? (
            <input
              value={label}
              placeholder="Name"
              onChange={(e) => setLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") cancelForm();
              }}
              aria-label={`${title} key name`}
              autoComplete="off"
              spellCheck={false}
              autoFocus
              className="klide-field"
              style={{ width: "100%", height: 34, padding: "0 10px" }}
            />
          ) : (
            <span style={{ justifySelf: "end" }}>{statusText}</span>
          )}
          <MethodToggle
            method={method}
            onChange={(next) => {
              setMethod(next);
              // Switching to Env ref writes the conventional reference into the
              // field, ready to Save or edit; switching back clears it untouched.
              if (next === "ref" && !value.trim()) setValue(suggestedRef);
              else if (next === "paste" && value === suggestedRef) setValue("");
            }}
          />
          <input
            type={method === "ref" ? "text" : "password"}
            value={value}
            placeholder={method === "ref" ? suggestedRef : placeholder}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void save();
              else if (e.key === "Escape" && form) cancelForm();
            }}
            aria-label={method === "ref" ? `${title} env reference` : `${title} API key`}
            autoComplete="off"
            spellCheck={false}
            autoFocus={form === "edit"}
            className="klide-field"
            style={{
              width: "100%",
              height: 34,
              padding: "0 12px",
            }}
          />
          <LinkButton onClick={() => void save()}>
            {busy ? <DotGridLoader size={14} color="currentColor" label="Saving" /> : "Save"}
          </LinkButton>
          {form && status.hasKey ? (
            <GhostButton onClick={cancelForm}>Cancel</GhostButton>
          ) : (
            // Held in place when there's nothing to clear, so the column stays.
            <span style={{ visibility: canClear ? "visible" : "hidden" }} aria-hidden={!canClear}>
              <GhostButton onClick={clear}>Clear</GhostButton>
            </span>
          )}
        </div>
        )
      }
    />
  );
}

// What each endpoint variable is called beside its field. The variable name
// stays the fallback, and is what the env / `.env` route reads.
const ENDPOINT_VAR_LABEL: Record<string, string> = {
  AZURE_RESOURCE_NAME: "Resource name",
  AWS_REGION: "Region",
  GOOGLE_CLOUD_PROJECT: "Project ID",
  CLOUDFLARE_ACCOUNT_ID: "Account ID",
  CLOUDFLARE_GATEWAY_ID: "Gateway ID",
};

const ENDPOINT_VAR_PLACEHOLDER: Record<string, string> = {
  AZURE_RESOURCE_NAME: "my-resource",
  AWS_REGION: "us-east-1",
  GOOGLE_CLOUD_PROJECT: "my-project",
  CLOUDFLARE_ACCOUNT_ID: "Account ID from the dashboard URL",
  CLOUDFLARE_GATEWAY_ID: "my-gateway",
};

// The account-scoped half of an endpoint — the Azure resource, AWS region or
// Cloudflare account its URL names. Saved on Enter or blur; a value from the
// environment shows as the placeholder and stays until one is typed here.
function EndpointFields({
  provider,
  title,
  workspaceRoot,
  onChange,
}: {
  provider: string;
  title: string;
  workspaceRoot: string | null;
  onChange: () => void;
}) {
  const [vars, setVars] = useState<EndpointVarStatus[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await readProviderEndpoint(provider, workspaceRoot);
      setVars(next);
      setDrafts(Object.fromEntries(next.map((v) => [v.name, v.source === "settings" ? v.value ?? "" : ""])));
    } catch {
      setVars([]);
    }
  }, [provider, workspaceRoot]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function commit(v: EndpointVarStatus) {
    const draft = (drafts[v.name] ?? "").trim();
    const current = v.source === "settings" ? v.value ?? "" : "";
    if (draft === current) return;
    setError(null);
    try {
      await setProviderEndpointValue(v.name, draft || null);
      await refresh();
      onChange();
    } catch (e) {
      setError(errMessage(e));
      notify(`Couldn't save ${title} ${ENDPOINT_VAR_LABEL[v.name] ?? v.name}: ${errMessage(e)}`, { tone: "error" });
    }
  }

  return (
    <div style={{ display: "grid", gap: 8, padding: "4px 0 2px" }}>
      {vars.map((v) => {
        const label = ENDPOINT_VAR_LABEL[v.name] ?? v.name;
        const fromEnv = v.source === "env" ? v.value : null;
        return (
          <label
            key={v.name}
            style={{ display: "grid", gridTemplateColumns: "120px minmax(0, 1fr) auto", alignItems: "center", gap: 12 }}
          >
            <span className="klide-row-description" style={{ margin: 0 }}>
              {label}
            </span>
            <input
              value={drafts[v.name] ?? ""}
              placeholder={fromEnv ?? ENDPOINT_VAR_PLACEHOLDER[v.name] ?? v.name}
              onChange={(e) => setDrafts((d) => ({ ...d, [v.name]: e.target.value }))}
              onBlur={() => void commit(v)}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              }}
              aria-label={`${title} ${label}`}
              autoComplete="off"
              spellCheck={false}
              className="klide-field"
              style={{ width: "100%", height: 34, padding: "0 12px" }}
            />
            {v.source === "none" ? (
              <StatusText tone="warn">Needed</StatusText>
            ) : v.source === "env" ? (
              <StatusText tone="idle">From {v.name}</StatusText>
            ) : (
              <StatusText tone="ok">Saved</StatusText>
            )}
          </label>
        );
      })}
      {error && (
        <p className="klide-row-description" style={{ margin: 0 }}>
          {error}
        </p>
      )}
    </div>
  );
}

// A provider's saved keys under its row: the one in use says so; any other
// can be made main or removed (hover). A pasted key shows only its name.
function SavedKeyList({
  keys,
  main,
  busy,
  onUse,
  onRemove,
}: {
  keys: SavedKey[];
  main: string | null;
  busy: boolean;
  onUse: (key: SavedKey) => void;
  onRemove: (key: SavedKey) => void;
}) {
  return (
    <ul className="klide-key-list" aria-label="Saved keys">
      {keys.map((key) => {
        const inUse = key.id === main;
        return (
          <li key={key.id} className="klide-key-list-row">
            <span className="klide-key-list-label">{key.label}</span>
            <span className="klide-key-list-source" data-reference={key.reference ? "" : undefined}>
              {key.reference ?? "Keychain"}
            </span>
            <span className="klide-key-list-actions">
              {!inUse && (
                <GhostButton onClick={() => !busy && onUse(key)}>Use</GhostButton>
              )}
              <GhostButton onClick={() => !busy && onRemove(key)}>Remove</GhostButton>
            </span>
            <span className="klide-key-list-state">
              {inUse ? <StatusText tone="ok">In use</StatusText> : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

// ── Per-provider balance calculator ──────────────────────────────────
// Providers without a live balance API (everyone but OpenRouter) can still
// show "how much is left": the user enters what they topped up, and we
// subtract the spend Klide has already tracked (sum of run costUsd for that
// provider). Top-up amounts are not secrets, so they live in localStorage.
export const BUDGET_KEY = (p: string) => `klide.budget.${p}`;

export function readBudget(p: string): number | null {
  try {
    const raw = localStorage.getItem(BUDGET_KEY(p));
    const n = raw == null ? NaN : parseFloat(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function readAllBudgets(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of API_KEY_PROVIDERS) {
    const n = readBudget(p.id);
    if (n != null) out[p.id] = n;
  }
  return out;
}

export function writeBudget(p: string, n: number | null) {
  try {
    if (n != null && n > 0) localStorage.setItem(BUDGET_KEY(p), String(n));
    else localStorage.removeItem(BUDGET_KEY(p));
  } catch {
    /* private mode / quota — the figure just won't persist */
  }
}

export function providerColor(id: string): string {
  return providerChartColor(id) ?? "var(--accent)";
}

// One balance donut in the provider row: used vs left, with the remaining
// figure in the centre and the provider's logo + name beneath. Clicking the
// card selects the provider (swaps the chart below); the small pencil opens an
// inline top-up field so you can set/edit "$ added" without leaving the row.
// Memoised so selecting one provider doesn't re-render the other donuts.
export const BalanceDonut = memo(function BalanceDonut({
  provider,
  used,
  added,
  usageLoaded,
  selected,
  onSelect,
  onSetBudget,
}: {
  provider: { id: string; title: string };
  used: number;
  added: number | null;
  // Whether spend has been parsed yet. Before "Load usage" we don't know
  // `used`, so the donut shows the top-up amount, not a misleading $0-spent.
  usageLoaded: boolean;
  selected: boolean;
  onSelect: (id: string) => void;
  onSetBudget: (id: string, n: number | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const remaining = added != null ? added - used : null;
  const color = providerColor(provider.id);
  const track = "color-mix(in srgb, var(--fg-subtle) 16%, var(--bg))";
  const segments = !usageLoaded
    ? [{ key: "budget", color: added != null ? color : track, value: 1, title: added != null ? `Topped up ${formatUsd(added)}` : "No top-up set" }]
    : added != null
      ? [
          { key: "used", color, value: used, title: `Used ${formatUsd(used)}` },
          {
            key: "left",
            color: track,
            value: Math.max(0, remaining ?? 0),
            title: `Left ${formatUsd(Math.max(0, remaining ?? 0))}`,
          },
        ]
      : [{ key: "empty", color: track, value: 1, title: "No top-up set" }];
  const centerValue = !usageLoaded
    ? added != null
      ? formatUsd(added)
      : "—"
    : added != null
      ? formatUsd(Math.max(0, remaining ?? 0))
      : "—";
  const centerLabel = usageLoaded ? "left" : added != null ? "added" : "set $";

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onClick={() => onSelect(provider.id)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(provider.id);
        }
      }}
      style={{
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 8,
        padding: "10px 4px",
        border: "1px solid",
        borderColor: selected ? "var(--border-strong)" : "transparent",
        borderRadius: "var(--radius-lg)",
        background: selected ? "var(--bg-hover)" : "transparent",
        cursor: "default",
        transition:
          "background var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out)",
      }}
    >
      <DonutChart size={84} segments={segments} centerValue={centerValue} centerLabel={centerLabel} />
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, maxWidth: "100%" }}>
        <ProviderLogo id={provider.id as ProviderId} size={24} />
        <span
          style={{
            color: selected ? "var(--fg-strong)" : "var(--fg)",
            fontSize: 12,
            fontWeight: 500,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {provider.title}
        </span>
      </span>

      {/* Inline top-up editor: a pencil/＋ chip that expands to a $ field. */}
      {editing ? (
        <span onClick={(e) => e.stopPropagation()}>
          <TopUpInput
            autoFocus
            added={added}
            onAdded={(n) => {
              onSetBudget(provider.id, n);
              setEditing(false);
            }}
            label={`${provider.title} amount added`}
          />
        </span>
      ) : (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setEditing(true);
          }}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            height: 24,
            padding: "0 8px",
            border: "var(--hairline)",
            borderRadius: 6,
            background: "transparent",
            color: "var(--fg-subtle)",
            fontFamily: "var(--font-mono)",
            fontSize: 11,
            whiteSpace: "nowrap",
            cursor: "default",
          }}
        >
          <PencilIcon size={11} />
          {added != null ? `$${added}` : "Add $"}
        </button>
      )}
    </div>
  );
});

// Top-up entry — number field committing on blur / Enter.
export function TopUpInput({
  added,
  onAdded,
  label,
  autoFocus = false,
}: {
  added: number | null;
  onAdded: (n: number | null) => void;
  label: string;
  autoFocus?: boolean;
}) {
  const [draft, setDraft] = useState(added != null ? String(added) : "");
  useEffect(() => {
    setDraft(added != null ? String(added) : "");
  }, [added]);
  const commit = () => {
    const n = parseFloat(draft);
    onAdded(Number.isFinite(n) && n > 0 ? n : null);
  };
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        height: 30,
        padding: "0 8px",
        gap: 2,
        border: "var(--line-w) solid var(--border-strong)",
        borderRadius: 6,
        background: "var(--bg)",
      }}
    >
      <span style={{ color: "var(--fg-subtle)", fontFamily: "var(--font-mono)", fontSize: 12 }}>$</span>
      <input
        type="number"
        min={0}
        step="0.01"
        autoFocus={autoFocus}
        value={draft}
        placeholder="0.00"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
        aria-label={label}
        style={{
          width: 72,
          height: 28,
          border: "none",
          background: "transparent",
          color: "var(--fg-strong)",
          fontFamily: "var(--font-mono)",
          fontSize: 12,
          outline: "none",
        }}
      />
    </span>
  );
}

// The "Balance" block: spend Klide tracked per provider, against a top-up the
// user enters. Loads runs once (same cache the Stats panel uses) and pulls
// any live balances on the side.
export function ProviderBalanceBlock() {
  // Parsing run history is the slow part, so we don't do it on tab open — the
  // user taps "Load usage" (or it's instant when the Stats cache is warm).
  const [runs, setRuns] = useState<Run[]>(() => peekAgentRunsCache(1000, 0) ?? []);
  const [loaded, setLoaded] = useState(() => peekAgentRunsCache(1000, 0) !== null);
  const [loading, setLoading] = useState(false);
  const [budgets, setBudgets] = useState<Record<string, number>>(() => readAllBudgets());
  const [live, setLive] = useState<Record<string, number>>({});
  // Provider id whose detail chart is showing, or null for the global view.
  const [selected, setSelected] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const all = await fetchAgentRunsCached(1000, 0);
      setRuns(all);
      setLoaded(true);
    } catch {
      /* outside Tauri — nothing to load */
    } finally {
      setLoading(false);
    }
  }, []);

  // Live balances (OpenRouter) — only after usage is loaded, so opening the
  // tab stays quiet. Cheap + non-blocking; no-ops for providers without one.
  useEffect(() => {
    if (!loaded) return;
    let cancel = false;
    void (async () => {
      for (const p of API_KEY_PROVIDERS) {
        try {
          const c = await invoke<ProviderCredits | null>("ai_provider_credits", { provider: p.id });
          if (!cancel && c?.remaining != null) {
            setLive((prev) => ({ ...prev, [p.id]: c.remaining as number }));
          }
        } catch {
          /* no balance endpoint for this provider */
        }
      }
    })();
    return () => {
      cancel = true;
    };
  }, [loaded]);

  const usedByProvider = useMemo(() => {
    const m: Record<string, number> = {};
    for (const r of runs) {
      if (r.source !== "klide" || !r.provider) continue;
      m[r.provider] = (m[r.provider] ?? 0) + (r.costUsd ?? 0);
    }
    return m;
  }, [runs]);

  // Stable callbacks so the memoised donuts don't all re-render on every
  // selection / edit — only the one whose props actually changed does.
  const setBudget = useCallback((id: string, n: number | null) => {
    writeBudget(id, n);
    setBudgets((prev) => {
      const next = { ...prev };
      if (n != null && n > 0) next[id] = n;
      else delete next[id];
      return next;
    });
  }, []);

  const onSelect = useCallback((id: string) => {
    setSelected((cur) => (cur === id ? null : id));
  }, []);

  // Order by name, but providers with spend, then with a top-up, lead.
  const ordered = useMemo(() => {
    const weight = (id: string) => ((usedByProvider[id] ?? 0) > 0 ? 2 : 0) + (budgets[id] != null ? 1 : 0);
    return [...API_KEY_PROVIDERS].sort((a, b) => weight(b.id) - weight(a.id) || a.title.localeCompare(b.title));
  }, [usedByProvider, budgets]);

  const hostedIds = API_KEY_PROVIDERS.map((p) => p.id);
  const selProvider = selected ? API_KEY_PROVIDERS.find((p) => p.id === selected) ?? null : null;

  // Global chart: hosted-provider runs, stacked by provider (brand colours).
  const globalRuns = useMemo(
    () => runs.filter((r) => r.source === "klide" && r.provider != null && hostedIds.includes(r.provider)),
    [runs],
  );
  const globalGroupOrder = useMemo(
    () =>
      ordered
        .filter((p) => (usedByProvider[p.id] ?? 0) > 0)
        .map((p) => ({ key: `klide:${p.id}`, color: providerColor(p.id), label: p.title, logo: p.id })),
    [ordered, usedByProvider],
  );

  // Provider chart: that provider's runs, stacked by model (shades of its hue).
  const providerRuns = useMemo(
    () => (selected ? runs.filter((r) => r.source === "klide" && r.provider === selected) : []),
    [runs, selected],
  );
  const providerKeyOf = useCallback((r: Run) => r.model?.trim() || "unknown", []);
  const providerGroupOrder = useMemo(() => {
    if (!selected) return [];
    const totals = new Map<string, number>();
    for (const r of providerRuns) {
      const k = r.model?.trim() || "unknown";
      totals.set(k, (totals.get(k) ?? 0) + runCost(r));
    }
    const color = providerColor(selected);
    const STEPS = [100, 72, 50, 34, 22, 14];
    return [...totals.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([k], i) => ({
        key: k,
        label: k,
        color: `color-mix(in srgb, ${color} ${STEPS[i % STEPS.length]}%, var(--bg-elevated))`,
      }));
  }, [selected, providerRuns]);

  const totalUsed = Object.values(usedByProvider).reduce((s, v) => s + v, 0);

  return (
    <Panel>
      <div style={{ position: "relative", padding: "16px 14px 18px" }}>
        {/* Donut grid — wraps, so every provider keeps a readable width. */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(112px, 1fr))", gap: 6 }}>
          {ordered.map((p) => (
            <BalanceDonut
              key={p.id}
              provider={p}
              used={usedByProvider[p.id] ?? 0}
              added={budgets[p.id] ?? null}
              usageLoaded={loaded}
              selected={selected === p.id}
              onSelect={onSelect}
              onSetBudget={setBudget}
            />
          ))}
        </div>

        {/* Provider selector and chart */}
        <div
          style={{
            position: "relative",
            marginTop: 16,
            border: "var(--line-w) solid color-mix(in srgb, var(--border-strong) 72%, transparent)",
            borderRadius: "var(--radius-lg)",
            background: "var(--bg-elevated)",
            padding: "14px 16px",
          }}
        >
          {!loaded ? (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 10,
                padding: "16px 0",
              }}
            >
              <span style={{ color: "var(--fg-subtle)", fontSize: 12.5 }}>
                See how much of each provider's top-up you've spent.
              </span>
              <button
                type="button"
                onClick={() => void load()}
                disabled={loading}
                style={{
                  height: 32,
                  padding: "0 16px",
                  border: "var(--line-w) solid var(--border-strong)",
                  borderRadius: 7,
                  background: "var(--bg)",
                  color: "var(--fg-strong)",
                  fontSize: 12,
                  fontWeight: 500,
                  cursor: "default",
                }}
              >
                {loading ? "Loading…" : "Load usage"}
              </button>
            </div>
          ) : (
          <>
          {/* Header */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              marginBottom: 14,
              flexWrap: "wrap",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              {selProvider && <ProviderLogo id={selProvider.id as ProviderId} size={24} />}
              <span style={{ color: "var(--fg-strong)", fontSize: 13, fontWeight: 600 }}>
                {selProvider ? `${selProvider.title} usage` : "All API providers"}
              </span>
            </span>
            {selProvider ? (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                <span
                  style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: 11.5,
                    color: "var(--fg-subtle)",
                    whiteSpace: "nowrap",
                  }}
                >
                  {formatUsd(usedByProvider[selProvider.id] ?? 0)} used
                  {budgets[selProvider.id] != null && (
                    <>
                      {GAP}
                      <span
                        style={{
                          color:
                            budgets[selProvider.id] - (usedByProvider[selProvider.id] ?? 0) < 0
                              ? "var(--danger)"
                              : "var(--fg-strong)",
                        }}
                      >
                        {formatUsd(budgets[selProvider.id] - (usedByProvider[selProvider.id] ?? 0))} left
                      </span>
                    </>
                  )}
                  {live[selProvider.id] != null && <>{GAP}{formatUsd(live[selProvider.id])} live</>}
                </span>
              </span>
            ) : (
              <span style={{ fontFamily: "var(--font-mono)", fontSize: 11.5, color: "var(--fg-subtle)" }}>
                {formatUsd(totalUsed)} used. Click a provider for its breakdown
              </span>
            )}
          </div>

          {/* Chart */}
          {selProvider ? (
            providerGroupOrder.length > 0 ? (
              <UsageHistogram
                runs={providerRuns}
                metric="cost"
                groupOrder={providerGroupOrder}
                keyOf={providerKeyOf}
              />
            ) : (
              <div style={{ color: "var(--fg-subtle)", fontSize: 12, padding: "8px 0 14px" }}>
                No tracked spend for {selProvider.title} yet.
              </div>
            )
          ) : globalGroupOrder.length > 0 ? (
            <UsageHistogram runs={globalRuns} metric="cost" groupOrder={globalGroupOrder} />
          ) : (
            <div style={{ color: "var(--fg-subtle)", fontSize: 12, padding: "8px 0 14px" }}>
              No tracked API spend yet. Run a conversation against a hosted provider and come back.
            </div>
          )}
          </>
          )}
        </div>
      </div>
    </Panel>
  );
}

// Compact two-segment switch between the pasted-key (Keychain) and the
// env-reference (.env) methods. Quiet at rest; the active segment carries the
// accent tint, matching the picker chips elsewhere.
export function MethodToggle({
  method,
  onChange,
}: {
  method: "paste" | "ref";
  onChange: (m: "paste" | "ref") => void;
}) {
  const seg = (m: "paste" | "ref", label: string) => {
    const active = method === m;
    return (
      <button
        type="button"
        onClick={() => onChange(m)}
        aria-pressed={active}
        style={{
          height: 26,
          // Fixed width: the bold active label mustn't nudge the row's columns.
          width: 54,
          padding: 0,
          border: "none",
          borderRadius: 6,
          background: active ? "var(--bg-elevated)" : "transparent",
          boxShadow: active ? "var(--shadow-raised)" : "none",
          color: active ? "var(--fg-strong)" : "var(--fg-subtle)",
          fontSize: 11.5,
          fontWeight: active ? 600 : 500,
          cursor: "default",
          transition: "background 120ms ease, color 120ms ease",
        }}
      >
        {label}
      </button>
    );
  };
  return (
    <div
      role="group"
      aria-label="Key method"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 2,
        padding: 2,
        borderRadius: 8,
        background: "var(--bg-hover)",
        border: "var(--hairline)",
      }}
    >
      {seg("paste", "Paste")}
      {seg("ref", "Env ref")}
    </div>
  );
}
