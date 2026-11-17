// The Welcome screen's "Connect a model" card — the beginning of the story,
// shown only when no way in exists yet: no API key, no logged-in CLI, no
// local model, no self-hosted endpoint. Three quiet paths, one card, never a
// wizard that blocks anything: pick a subscription CLI (install + login in
// Klide), paste an API key, or go to the local-model setup in Settings.

import { useEffect, useMemo, useState, Suspense } from "react";
import {
  PROVIDER_GROUPS,
  providerNeedsApiKey,
} from "../agent/providers";
import { DELEGATE_IDS } from "../delegates";
import {
  addProviderKey,
  listProviderModels,
  readLocalProviderStatus,
  readProviderKeyStatus,
  readSubscriptionStatus,
} from "../ipc/aiProviders";
import { useCustomProviders } from "../hooks/useCustomProviders";
import { CLIS_CHANGED_EVENT } from "../hooks/useMissingDelegateClis";
import { CliSetupDialog } from "./lazySurfaces";
import { ProviderLogo } from "./ai/icons";
import { hostedProviderRows } from "../agent/providerCatalog";
import { openSettingsSection } from "../settingsNavigation";
import { notify } from "../toast";
import { errMessage } from "../errors";

/** localStorage flag set by "Not now" — the card stays away for this
 *  machine until a way in exists (the probe) or Settings is used. */
const DISMISSED_KEY = "klide.welcome-setup-dismissed";

/** The decision, pure so it can be tested: is any way in already there? */
export function modelSetupNeeded(input: {
  anyKey: boolean;
  anyConnectedDelegate: boolean;
  anyLocalServer: boolean;
  customCount: number;
}): boolean {
  return !(
    input.anyKey ||
    input.anyConnectedDelegate ||
    input.anyLocalServer ||
    input.customCount > 0
  );
}

/** True when the Welcome card should show: probing says nothing is usable.
 *  Re-probes when a CLI install or login may have changed the answer. */
export function useModelSetupState(): "checking" | "needed" | "done" {
  const [state, setState] = useState<"checking" | "needed" | "done">("checking");
  const [nonce, setNonce] = useState(0);
  const customProviders = useCustomProviders();

  useEffect(() => {
    const refresh = () => setNonce((n) => n + 1);
    window.addEventListener(CLIS_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(CLIS_CHANGED_EVENT, refresh);
  }, []);

  useEffect(() => {
    let cancelled = false;
    // The hosted providers worth probing for a key — the same rows the
    // Focus picker probes, so "usable" means the same thing everywhere.
    const keyed = PROVIDER_GROUPS.flatMap((group) => group.items).filter(
      (item) => item.available && providerNeedsApiKey(item.id),
    );
    (async () => {
      const [keys, subs, ollama, llamacpp] = await Promise.all([
        Promise.all(
          keyed.map((item) =>
            readProviderKeyStatus(item.id)
              .then((s) => s.hasKey)
              .catch(() => false),
          ),
        ),
        Promise.all(
          DELEGATE_IDS.map((id) =>
            readSubscriptionStatus(id)
              .then((s) => s.installed && s.connected)
              .catch(() => false),
          ),
        ),
        readLocalProviderStatus("ollama").catch(() => false),
        readLocalProviderStatus("llamacpp").catch(() => false),
      ]);
      if (cancelled) return;
      setState(
        modelSetupNeeded({
          anyKey: keys.some(Boolean),
          anyConnectedDelegate: subs.some(Boolean),
          anyLocalServer: ollama || llamacpp,
          customCount: customProviders.length,
        })
          ? "needed"
          : "done",
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [nonce, customProviders.length]);

  return state;
}

/** One path on the card — a quiet row, logo first, like every provider row. */function SetupPath({
  icon,
  title,
  sub,
  onClick,
}: {
  icon: React.ReactNode;
  title: string;
  sub: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="klide-welcome-glass-btn"
      style={{ width: "100%", justifyContent: "flex-start", textAlign: "left" }}
      onClick={onClick}
    >
      {icon}
      <span style={{ minWidth: 0 }}>
        <span style={{ display: "block", fontSize: 12.5 }}>{title}</span>
        <span style={{ display: "block", fontSize: 11, opacity: 0.65 }}>{sub}</span>
      </span>
    </button>
  );
}

/** The few providers a first key most often comes from — the full list lives
 *  in Settings; the card keeps the choice small and common. Derived from the
 *  catalog the picker already ships, not the Settings module, so nothing
 *  heavy joins the entry chunk. */
const QUICK_KEY_PROVIDERS = [
  "anthropic",
  "openrouter",
  "openai",
  "mistral",
  "deepseek",
  "xai",
];

export function WelcomeModelSetup() {
  const state = useModelSetupState();
  const [dismissed, setDismissed] = useState(
    () => localStorage.getItem(DISMISSED_KEY) === "1",
  );
  const [setupOpen, setSetupOpen] = useState(false);
  const [keyForm, setKeyForm] = useState(false);
  const quickKeys = useMemo(
    () =>
      hostedProviderRows()
        .filter((row) => QUICK_KEY_PROVIDERS.includes(row.id))
        .map((row) => ({ id: row.id, title: row.label })),
    [],
  );
  const [keyProvider, setKeyProvider] = useState(QUICK_KEY_PROVIDERS[0]);
  const [keyValue, setKeyValue] = useState("");
  const [saving, setSaving] = useState(false);

  if (state !== "needed" || dismissed) return null;

  async function saveKey() {
    const key = keyValue.trim();
    if (!key || saving) return;
    setSaving(true);
    try {
      await addProviderKey(keyProvider, { key, makeMain: true });
      // "Saved" is not "works": the cheapest authenticated call says which.
      const label = quickKeys.find((p) => p.id === keyProvider)?.title ?? keyProvider;
      try {
        await listProviderModels(keyProvider);
        notify(`${label} connected.`, { tone: "success" });
      } catch {
        notify("Key saved, but it didn't verify — check it in Settings.", { tone: "warn" });
      }
      setKeyValue("");
      setKeyForm(false);
      // The probe re-runs on the next mount; this card's own state goes too.
      window.dispatchEvent(new CustomEvent(CLIS_CHANGED_EVENT));
    } catch (e) {
      notify(`Could not save the key: ${errMessage(e)}`, { tone: "error" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <section
        className="klide-welcome-rise"
        style={{ marginTop: 28 }}
        aria-label="Connect a model"
      >
        <div className="klide-welcome-rlabel">
          Connect a model
          <span className="line" />
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <SetupPath
            icon={<ProviderLogo id="claude-code" size={16} />}
            title="Use a subscription"
            sub="Install Claude Code or OpenCode here, log in once — no API key"
            onClick={() => setSetupOpen(true)}
          />
          <SetupPath
            icon={<ProviderLogo id="anthropic" size={16} />}
            title="Paste an API key"
            sub="Anthropic, OpenRouter, OpenAI and others — kept in your Keychain"
            onClick={() => setKeyForm(true)}
          />
          <SetupPath
            icon={<ProviderLogo id="llamacpp" size={16} />}
            title="Run a local model"
            sub="Llama on this Mac — private, offline"
            onClick={() => openSettingsSection("local-ai")}
          />
        </div>
        {keyForm && (
          <div className="klide-welcome-composer" style={{ marginTop: 10 }}>
            <div className="klide-welcome-composer-row">
              <select
                className="klide-welcome-input"
                value={keyProvider}
                onChange={(e) => setKeyProvider(e.target.value)}
                aria-label="Key provider"
                style={{ maxWidth: 160 }}
              >
                {quickKeys.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                  </option>
                ))}
              </select>
              <input
                className="klide-welcome-input"
                type="password"
                spellCheck={false}
                autoComplete="off"
                placeholder="sk-…"
                value={keyValue}
                disabled={saving}
                onChange={(e) => setKeyValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void saveKey();
                  }
                }}
              />
              <button
                type="button"
                className="klide-welcome-glass-btn"
                data-primary="true"
                disabled={saving || !keyValue.trim()}
                onClick={() => void saveKey()}
              >
                {saving ? "Saving…" : "Save"}
              </button>
            </div>
            <div className="klide-welcome-composer-hint">
              The key goes to your macOS Keychain, never to a project.
            </div>
          </div>
        )}
        <button
          type="button"
          className="klide-welcome-glass-btn"
          data-quiet="true"
          style={{ marginTop: 10, alignSelf: "flex-start", fontSize: 11 }}
          onClick={() => {
            localStorage.setItem(DISMISSED_KEY, "1");
            setDismissed(true);
          }}
        >
          Not now — you can set this up in Settings
        </button>
      </section>
      {setupOpen && (
        <Suspense fallback={null}>
          <CliSetupDialog provider={null} onClose={() => setSetupOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
