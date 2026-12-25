import { useEffect, useRef, useState } from "react";
import { SuccessIcon, KeyIcon } from "../icons";
import { DELEGATES, isDelegateId, type DelegateId } from "../delegates";
import { hostedProviderRows, providerRowsIn, providerGroup, providerLabel, isBuiltinProviderId } from "../agent/providerCatalog";
import { type ProviderId } from "../agent/types";
import { CLI_DEFAULT_MODEL, defaultModelForProvider } from "../agent/providers";
import {
  addProviderKey, listProviderModels, readProviderKeyStatus,
  readSubscriptionStatus, type SubscriptionStatus,
} from "../ipc/aiProviders";
import { ProviderLogo } from "./ai/icons";
import { SelectMenu } from "./SelectMenu";
import { DelegateLoginModal } from "./lazySurfaces";
import { listAccounts, saveCurrentAccount, type AccountsView } from "../ipc/accounts";
import { errMessage } from "../errors";
import type { Space } from "../spaces";

const delegates = DELEGATES.filter(d => d.supportsAccounts);
type Connection = { status: SubscriptionStatus; view?: AccountsView };

/** `logins` off: a CLI follows its current login, with no saved one to pick. */
export function SpaceAgents({ space, change, pick, onReady, logins = true }: { logins?: boolean; space: Space; pick: (update: () => void) => void; onReady: (ready: boolean) => void; change: (fields: Partial<Space>) => void }) {
  const { provider, account, model } = space;
  const [results, setResults] = useState<Partial<Record<DelegateId, Connection>>>({});
  const [login, setLogin] = useState<DelegateId>();
  const [version, refresh] = useState(0);
  const [models, setModels] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [hasKey, setHasKey] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const apiKey = useRef<HTMLInputElement>(null);
  const hosted = provider && providerGroup(provider) === "hosted";
  const local = provider && providerGroup(provider) === "local";
  const cli = provider && isDelegateId(provider) ? results[provider] : undefined;

  useEffect(() => {
    let live = true;
    for (const { id } of delegates) {
      void Promise.all([
        readSubscriptionStatus(id),
        listAccounts(id).catch(() => undefined),
      ]).then(([status, view]) => {
        if (live) setResults(old => ({ ...old, [id]: { status, view } }));
      }).catch(e => {
        if (live) setResults(old => ({ ...old, [id]: { status: { provider: id, loginOptions: [], installed: false, connected: false, detail: errMessage(e) } } }));
      });
    }
    return () => { live = false; };
  }, [version]);

  useEffect(() => {
    let live = true;
    setModels([]); setError(""); setHasKey(undefined);
    if (!provider) return;
    void (async () => {
      if (hosted) {
        const status = await readProviderKeyStatus(provider);
        if (!live) return;
        setHasKey(status.hasKey);
        if (!status.hasKey) return;
      }
      const list = await listProviderModels(provider);
      if (!live) return;
      setModels(list);
      if (local && !list.length) {
        setError("No models found. Start the server and load a model, then refresh.");
      } else if ((local && !list.includes(model || "")) || (hosted && !model && list.length)) {
        change({ model: list[0] });
      }
    })().catch(e => { if (live) setError(errMessage(e)); });
    return () => { live = false; };
    // Refresh on connection changes. Choosing another model needs no new probe.
  }, [provider, version]);

  useEffect(() => {
    onReady(!saving && (!provider || (hosted ? !!hasKey && !!model : local ? models.includes(model || "") :
      !!cli?.status.installed && (account ? !!cli.view?.accounts.some(a => a.name === account) : !!cli.status.connected))));
  }, [provider, cli, account, model, models, hosted, hasKey, local, saving, onReady]);

  function select(id: ProviderId) {
    const view = isDelegateId(id) ? results[id]?.view : undefined;
    const snapshot = view?.accounts.find(a => a.active)?.name;
    pick(() => change({ provider: id, model: defaultModelForProvider(id), account: snapshot }));
  }

  async function saveLogin() {
    if (!provider) return;
    setSaving(true);
    try {
      const label = space.name.trim() + " · " + crypto.randomUUID().slice(0, 8);
      await saveCurrentAccount(provider, label);
      change({ account: label });
      refresh(n => n + 1);
    } catch (e) { setError(errMessage(e)); }
    finally { setSaving(false); }
  }

  async function saveKey() {
    const input = apiKey.current;
    if (!provider || !input?.value.trim() || saving) return;
    setSaving(true);
    try {
      await addProviderKey(provider, { key: input.value.trim(), label: space.name, makeMain: true });
      input.value = "";
      refresh(n => n + 1);
    } catch (e) { setError(errMessage(e)); }
    finally { setSaving(false); }
  }

  const modelOptions = Array.from(new Set([...(cli ? [CLI_DEFAULT_MODEL] : []), ...(model && !local ? [model] : []), ...models]));
  return <>
    <div className="rows" inert={saving}>
      {delegates.map(({ id, label }) => {
        const { status, view } = results[id] ?? {};
        const ready = status?.connected || (status?.installed && !!view?.accounts.length);
        const description = view?.accounts.find(a => a.active)?.identity.email || view?.currentUnsaved?.email || status?.detail;
        return <div key={id} className="row">
          <button type="button" className="grow pick" disabled={!status || (!ready && !status.installed && !status.installable)}
            onClick={() => ready ? (provider !== id && select(id)) : setLogin(id)}>
            <ProviderLogo id={id} size={22} />
            <span className="grow">{label}<small title={description}>{description || "Checking…"}</small></span>
            {provider === id && <span className="connected"><SuccessIcon size={16} />Default</span>}
          </button>
          {!ready && (status?.installed || status?.installable) &&
            <button type="button" className="minor" onClick={() => setLogin(id)}>{status.installed ? "Sign in" : "Install"}</button>}
        </div>;
      })}
      <button type="button" className="row" onClick={() => select("ollama")}>
        <ProviderLogo id="ollama" size={22} /><span className="grow">Local models<small>Use a local server</small></span>
        {local ? <SuccessIcon className="ok" /> : "Set up"}
      </button>
      <button type="button" className="row" onClick={() => select("openrouter")}>
        <KeyIcon size={22} /><span className="grow">API key<small>Use a hosted model</small></span>
        {hosted ? <SuccessIcon className="ok" /> : "Choose"}
      </button>
    </div>
    {logins && cli && provider && isDelegateId(provider) && <>
      <label className="line">Login
        <SelectMenu label="Login" value={account || ""} onChange={next => change({ account: next || undefined })} minWidth={260} options={[
          { value: "", label: "Current Mac login" },
          ...(cli.view?.accounts ?? []).map(a => {
            // Saved logins are named "Space · id" (saveLogin).
            const [label, hint] = a.name.split(" · ");
            return { value: a.name, label, hint, caption: a.identity.email || undefined };
          }),
        ]} />
      </label>
      {cli.view?.currentUnsaved && <button type="button" className="minor" disabled={saving} onClick={saveLogin}>Save current login for this space</button>}
      <small>{account && !cli.view?.accounts.some(a => a.name === account) ? "Saved login missing. Choose another login." :
        account ? "Opening this space activates this CLI login on your Mac." : "Follows the active login on this Mac."}</small>
    </>}
    {provider && (hosted || local) && <label className="line">{local ? "Local server" : "Provider"}
      <SelectMenu label={local ? "Local server" : "Provider"} value={provider} onChange={next => { if (isBuiltinProviderId(next)) select(next); }}
        options={(local ? providerRowsIn("local") : hostedProviderRows()).map(p => ({ value: p.id, label: p.label }))} />
    </label>}
    {hosted && hasKey === false && <div>
      <div className="line">
        <input key={provider} ref={apiKey} className="field" placeholder="API key" type="password" autoComplete="off" aria-label="API key"
          onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); void saveKey(); } }} />
        <button type="button" disabled={saving} className="minor" onClick={() => void saveKey()}>Save key</button>
      </div>
      <small>Saved to Keychain as the main key for this provider across Klide.</small>
    </div>}
    {provider && modelOptions.length > 0 && (!hosted || hasKey) && <label className="line model">Default model
      <SelectMenu label="Default model" value={model || ""} onChange={next => change({ model: next })} minWidth={260}
        options={modelOptions.map(m => ({ value: m, label: m === CLI_DEFAULT_MODEL ? "CLI default" : m }))} />
    </label>}
    {error && <small role="alert">{error}</small>}
    <div className="line utilities">
      <button type="button" className="quiet" onClick={() => refresh(n => n + 1)}>Refresh</button>
      {provider && <button type="button" className="quiet" onClick={() => pick(() => change({ provider: undefined, model: undefined, account: undefined }))}>Clear selection</button>}
    </div>
    {login && <DelegateLoginModal providerId={login} title={providerLabel(login) || login} workspaceRoot={null}
      install={!results[login]?.status.installed} onClose={() => setLogin(undefined)}
      onExited={() => { setResults({}); refresh(n => n + 1); }} />}
  </>;
}
