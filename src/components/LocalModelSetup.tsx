import { useEffect, useRef, useState } from "react";
import { isBuiltinProviderId, providerGroup, providerRowsIn } from "../agent/providerCatalog";
import { errMessage } from "../errors";
import { ArrowLeftIcon, ArrowRightIcon, ChevronIcon } from "../icons";
import {
  localModelOptions, readLlamaSetupInfo, readLocalSetupProgress, startLocalProvider,
  selectLlamaModel, testLocalModel, type LlamaSetupInfo, type LocalModelOptions,
} from "../ipc/aiProviders";
import { GAP } from "../gap";
import { morph } from "../morph";
import { modelBrand, MistralLogo } from "../modelBrand";
import { KlideMark, ProviderLogo } from "./ai/icons";
import { localModelSuggestions } from "./settings/localModelSuggestions";
import type { Space } from "../spaces";
import { SelectMenu } from "./SelectMenu";

const servers = providerRowsIn("local");
type Option = LocalModelOptions & { id: string; error?: string };
type Choice = { server: Option; id: string; name: string; source: string; installed: boolean;
  details?: LlamaSetupInfo["models"][number]; recommended: boolean; index: number };

// Keep the runtime ID untouched for persistence and inference.
function displayName(id: string) {
  const match = /^(llama|qwen|gemma)([0-9.]+):(\d+(?:\.\d+)?)b$/i.exec(id);
  if (!match) return id;
  const family = match[1].toLowerCase();
  const version = family === "qwen" ? "Qwen" + match[2] :
    (family === "llama" ? "Llama " : "Gemma ") + match[2];
  return version + " " + match[3] + "B";
}

const shortDescriptions: Record<string, string> = {
  "Qwen3 8B": "Coding and reasoning",
  "Ministral 3 3B": "Multilingual writing",
  "Klide 8B": "Tool use and file edits",
  "Llama 3.2 3B": "Lightweight everyday chat",
};

async function discover(id: string): Promise<Option> {
  try {
    return { id, ...await localModelOptions(id) };
  } catch (e) {
    return { id, models: [], running: false, error: errMessage(e) };
  }
}

// Keep the server identity even if two runtimes expose the same model ID.
// The native launcher uses a single alias, so never replace a running model.
function choicesFor(options: Option[], info?: LlamaSetupInfo) {
  const choices: Choice[] = [];
  for (const server of options) {
    const source = servers.find(s => s.id === server.id)?.label || server.id;
    for (const id of new Set(server.models)) {
      const managed = server.id === "llamacpp";
      const details = managed ? info?.models.find(m => m.id === id) : undefined;
      choices.push({ server, id, source, details, name: details?.label || displayName(id),
        installed: !managed || server.running, recommended: managed && id === info?.recommendedModel,
        index: choices.length });
    }
  }
  return choices.sort((a, b) => Number(b.recommended) - Number(a.recommended) || Number(b.installed) - Number(a.installed));
}

function ModelIdentity({ choice, featured, browsing }: { choice: Choice; featured?: boolean; browsing?: boolean }) {
  const { details, id, name, source, index, server } = choice;
  const Logo = details?.maker === "klide" ? KlideMark : details?.maker === "mistral" ? MistralLogo : modelBrand(id)?.Logo;
  const size = featured ? 34 : browsing ? 28 : 32;
  const summary = browsing && details ? shortDescriptions[name] : undefined;
  const description = summary || details?.description?.replace(/\.$/, "") || "Available through " + source;
  return <>
    <span className="local-logo" style={{ width: size, height: size, viewTransitionName: "local-logo-" + index }} aria-hidden>
      {Logo ? <Logo size={size} /> : isBuiltinProviderId(server.id) && <ProviderLogo id={server.id} size={size} />}
    </span>
    <span className="grow">
      <span className="local-name" style={{ viewTransitionName: "local-name-" + index }}>{name}</span>
      <small>{description}{browsing && details?.memoryGb ? GAP + details.memoryGb + " GB RAM" : ""}</small>
    </span>
  </>;
}

function guidance(option: Option) {
  if (option.error) return option.error;
  switch (option.id) {
    case "ollama": return option.running ? "No local models. Download one in Ollama, then refresh." : "Install Ollama and start it here, or use Klide’s setup.";
    case "mlx": return "Download an MLX model first, then refresh.";
    case "llamacpp": return "No compatible models found. Check Settings → Local AI.";
    case "lmstudio": return "Load a model in LM Studio and start its local server on port 1234, then refresh.";
    default: return "Open Llama app, load a model on port 9931, then refresh.";
  }
}

type Change = (fields: Partial<Space>) => void;

// Local setup is a branch of Agents. Going back restores the exact choice
// (including a saved CLI login) the user had before opening this branch.
export function useLocalChoice(space: Space, change: Change, move: (update: () => void) => void) {
  const [browsing, setBrowsing] = useState(false);
  // A saved local default is a selection, not an open picker. Only opening
  // the picker creates a draft and gives Back a snapshot to restore.
  const [previous, setPrevious] = useState<Pick<Space, "provider" | "model" | "account">>();
  const { provider, model, account } = space;
  function leave() {
    setBrowsing(false);
    if (previous) change(previous);
    setPrevious(undefined);
  }
  return {
    browsing, setBrowsing, title: browsing ? "Choose a model" : "Local models",
    active: !!previous, leave,
    open() {
      move(() => {
        setPrevious({ provider, model, account });
        if (!provider || providerGroup(provider) !== "local") {
          change({ provider: "ollama", model: undefined, account: undefined });
        }
      });
    },
    back() { move(() => browsing ? setBrowsing(false) : leave()); },
  };
}

export function LocalModelSetup({ space, change, local, dialog, onContinue, finishLabel = "Continue" }: {
  space: Space; change: Change; local: ReturnType<typeof useLocalChoice>; dialog?: boolean; onContinue: () => void; finishLabel?: string;
}) {
  const { provider, model } = space;
  const [options, setOptions] = useState<Option[]>([]);
  const [info, setInfo] = useState<LlamaSetupInfo>();
  const [progress, setProgress] = useState<number>();
  const [status, setStatus] = useState("Looking for local models…");
  const [error, setError] = useState("");
  const [passed, setPassed] = useState(false);
  const request = useRef(0);
  const selected = options.find(o => o.id === provider);
  const { browsing, setBrowsing } = local;
  const choices = choicesFor(options, info);
  const current = choices.find(c => c.server === selected && c.id === model);
  const installed = choices.filter(c => c.installed && c !== current);
  const recommendation = choices.find(c => c.recommended && c !== current);
  const machine = info?.machine;
  const hardware = [machine?.chip, machine?.memoryGb && machine.memoryGb + " GB unified memory"].filter(Boolean).join(GAP);

  function reset() {
    setPassed(false);
    setProgress(undefined);
    setError("");
    setStatus("");
    return ++request.current;
  }

  function choose(option: Option, preferred?: string) {
    if (!isBuiltinProviderId(option.id)) return;
    reset();
    change({ provider: option.id, model: preferred && option.models.includes(preferred) ? preferred : option.models[0] });
  }

  async function scan(detect: boolean) {
    const token = reset();
    setStatus("Looking for local models…");
    setOptions([]);
    const [found, setup] = await Promise.all([
      Promise.all(servers.map(s => discover(s.id))), readLlamaSetupInfo().catch(() => undefined),
    ]);
    if (token !== request.current) return;
    setInfo(setup);
    const managed = found.find(o => o.id === "llamacpp");
    if (managed && !managed.running && !managed.error) {
      if (setup) {
        const { suggested, larger, other } = localModelSuggestions(setup);
        const ids = new Set([setup.selectedModel, setup.recommendedModel, ...[...suggested, ...other, ...larger].map(m => m.id)]);
        managed.models = [...ids].filter((id): id is string => !!id && setup.models.some(m => m.id === id));
      } else {
        managed.models = [];
        managed.error = "Could not read the model catalog. Refresh to try again.";
      }
    }
    setOptions(found);
    // Lead with the Mac recommendation or existing managed selection.
    // Without either, prefer a live server to cached MLX weights.
    const preferred = managed?.models.find(id => id === (setup?.selectedModel || setup?.recommendedModel));
    const best = (preferred ? managed : undefined) ?? found.find(o => o.running && o.models.length)
      ?? found.find(o => o.id === "mlx" && o.models.length)
      ?? found.find(o => o.id === "llamacpp" && o.models.length);
    const target = (detect && best) || found.find(o => o.id === provider) || found[0];
    choose(target, target.id === provider && model ? model : target === managed ? preferred : undefined);
  }

  useEffect(() => {
    void scan(provider === "ollama" && !model);
    return () => { request.current++; };
    // A manual provider or model choice must never trigger auto-selection.
  }, []);

  useEffect(() => {
    if (!status || !selected || selected.running || !provider || !model) return;
    let live = true;
    const timer = setInterval(async () => {
      const progress = await readLocalSetupProgress(provider).catch(() => null);
      if (!live || !progress) return;
      if (progress.phase === "model") {
        setProgress(progress.totalBytes ? Math.min(100, 100 * progress.downloadedBytes / progress.totalBytes) : undefined);
        setStatus("Downloading…");
      } else if (progress.phase === "loading") {
        setProgress(undefined);
        setStatus("Loading model…");
      }
    }, 450);
    return () => { live = false; clearInterval(timer); };
  }, [provider, model, selected, !!status]);

  async function check() {
    if (!selected || !provider || status) return;
    const token = reset();
    try {
      if (!selected.running) {
        setStatus(provider === "llamacpp" ? "Setting up llama.cpp…" : "Starting server…");
        if (provider === "llamacpp" && model && model !== (info?.selectedModel || info?.recommendedModel)) {
          await selectLlamaModel(model);
          if (request.current !== token) return;
          setInfo(old => old && { ...old, selectedModel: model });
        }
        if (!await startLocalProvider({ provider, model: model || "" })) throw Error("Server did not start. Refresh and retry.");
        if (request.current !== token) return;
        if (provider === "ollama") { void scan(false); return; }
        setProgress(undefined);
        setOptions(old => old.map(o => o.id === provider ? { ...o, running: true,
          models: provider === "llamacpp" && model ? [model] : o.models } : o));
      }
      if (!model) throw Error("Choose a model to test.");
      setStatus("Waiting for a reply…");
      await testLocalModel(provider, model);
      if (request.current === token) morph(() => {
        if (request.current === token) { setPassed(true); setStatus(""); }
      });
    } catch (e) {
      if (request.current === token) { setStatus(""); setProgress(undefined); setError(errMessage(e)); }
    }
  }

  const canStart = selected && !selected.error && !selected.running && provider === "ollama";
  const action = canStart ? "Start Ollama" : selected?.running ? "Test model" :
    provider === "llamacpp" ? "Download & test" : "Start and test";
  const busy = !!status;
  const overBudget = current?.details && info?.memoryBudgetGb != null && current.details.memoryGb > info.memoryBudgetGb;
  const subtitle = browsing ? hardware || "Choose a model to review it." : "Run a model privately on this Mac.";

  function row(choice: Choice) {
    return <button type="button" className="local-row" key={choice.index} aria-current={choice === current}
      disabled={busy} onClick={() => morph(() => { choose(choice.server, choice.id); setBrowsing(false); })}>
      <ModelIdentity choice={choice} browsing={browsing} />
      <span className="local-meta">
        {!choice.installed && choice.details && <span>{choice.details.downloadGb} GB</span>}
        {browsing && choice.installed && <strong>Installed</strong>}
        {browsing && choice.recommended && !choice.installed && <strong>Recommended</strong>}
      </span>
      <ChevronIcon size={15} style={{ transform: "rotate(-90deg)" }} />
    </button>;
  }

  return <>
    {!dialog && <header><h1>{local.title}</h1><p>{subtitle}</p></header>}
    <div className="body local-body">
      {dialog && browsing && <p>{subtitle}</p>}
      {browsing ? <>
        <div className="local-panel local-list">{choices.map(row)}</div>
        <small>Selecting a model won’t start a download.</small>
      </> : <>
        <div className="local-caption">
          <span>{current?.recommended ? "Recommended for your Mac" : current ? "Selected model" : "This Mac"}</span>
          {choices.length > 0 && <button type="button" disabled={busy} onClick={() => morph(() => setBrowsing(true))}>Browse all</button>}
        </div>
        <section className="local-panel local-feature" aria-label="Local model settings" aria-busy={busy}>
          {current ? <>
            <div className="local-identity"><ModelIdentity choice={current} featured /></div>
            <div className="local-facts">
              {current.details?.memoryGb ? <span>{current.details.memoryGb} GB RAM</span> : <span>{current.source}</span>}
              {current.installed ? <span className="local-ok">Installed</span> :
                current.details && <span>{current.details.downloadGb} GB download</span>}
            </div>
          </> : <span role={selected?.error ? "alert" : "status"}>{status || (selected && guidance(selected))}</span>}
        </section>
        {overBudget && <small>This exceeds the estimated {info?.memoryBudgetGb?.toFixed(1)} GB model budget for this Mac.</small>}
        {installed.length > 0 ? <>
          <div className="local-caption">Installed on this Mac</div>
          <div className="local-panel local-installed">{installed.map(row)}</div>
        </> : recommendation && <>
          <div className="local-caption">Recommended for your Mac</div>
          <div className="local-panel local-installed">{row(recommendation)}</div>
        </>}
        {current && provider === "mlx" && !selected?.running && <small>Starting MLX may download missing model files.</small>}
        {error && <small role="alert">{error}</small>}
        {passed || busy ? <div className="local-status" role="status">
          {passed ? current?.name + " is ready to use." : current && (progress == null ? status : "Downloading " + Math.floor(progress) + "%")}
        </div> : <details className="local-details" key={provider} open={!current}>
          <summary>Advanced settings <ChevronIcon size={14} /></summary>
          <label className="line">Local server
            <SelectMenu label="Local server" value={provider || ""} onChange={id => {
              const option = options.find(o => o.id === id);
              if (option && option !== selected) choose(option);
            }} options={servers.map(s => ({ value: s.id, label: s.label }))} />
          </label>
          {current && <label className="line">Default model
            <SelectMenu label="Default model" value={current.id} onChange={id => choose(current.server, id)}
              options={choices.filter(c => c.server === current.server).map(c => ({ value: c.id, label: c.name }))} minWidth={260} />
          </label>}
          {(current || canStart) && <button type="button" className="quiet" onClick={() => void scan(false)}>Refresh models</button>}
        </details>}
      </>}
    </div>
    <div className="actions">
      <button className="back" type="button" onClick={local.back}><ArrowLeftIcon />Back</button>
      {!browsing && <button className="primary local-action" type="button" disabled={busy}
        onClick={() => {
          if (passed) onContinue();
          else if (current || canStart) void check();
          else void scan(false);
        }}>
        {busy && current && <span aria-hidden className="local-progress" data-pending={progress == null || undefined}
          style={{ width: progress == null ? undefined : progress + "%" }} />}
        {status || (passed ? finishLabel : current || canStart ? action : "Refresh models")}
        {!busy && <ArrowRightIcon />}
      </button>}
    </div>
  </>;
}
