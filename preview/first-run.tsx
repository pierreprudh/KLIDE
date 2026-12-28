// Browser-only prototype. No native calls, persistence or real credentials.
import { useState, useRef, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowLeft, ArrowRight, ArrowUp, Briefcase, CaretDown, CaretRight, Check, CheckCircle,
  Code, Folder, FolderOpen, GitBranch, GitFork, House, Key, Laptop,
  LockSimple, MagnifyingGlass, Moon, Plus, ShieldCheck, Sun, User, X, ArrowsClockwise,
} from "@phosphor-icons/react";
import { ScenePlayer } from "../src/components/ScenePlayer";
import "./first-run.css";

const people = [
  { login: "alexmorgan", name: "Alex Morgan", email: "alex@example.com" },
  { login: "alex-studio", name: "Alex Morgan", email: "alex@studio.example" },
  { login: "", name: "Alex Morgan", email: "alex@localhost" },
];
const agents = [
  { name: "Claude Code", logo: "claude-code-logo.png", models: ["Sonnet 4.6", "Opus 4.6"] },
  { name: "Codex", logo: "codex-logo.png", models: ["GPT-5.4", "GPT-5.3-Codex"] },
  { name: "OpenCode", logo: "opencode-logo-light.svg", models: ["GLM-5", "Kimi K2.5"] },
  { name: "Vibe", logo: "mistral-logo.png", models: ["Devstral 2", "Devstral Small 2"] },
  { name: "Local models", logo: "ollama-logo.png", models: ["Qwen3 Coder", "Gemma 4"] },
  { name: "API key", logo: "", models: ["OpenRouter", "Anthropic"] },
];
const stages = ["Your space", "Agents", "Projects", "Focus"];
const scenes = ["stones", "swell", "shoreline"] as const;
const params = new URLSearchParams(location.search);
const initial = Math.max(0, Math.min(3, (Number(params.get("step")) || 1) - 1));
const projectNames = [["atlas", "dotfiles", "pixel-garden", "notes"], ["studio-web", "design-system", "desktop", "docs"]];
const localNames = ["atlas", "sketchbook", "playground"];
const seed = (id: number) => ({
  id, label: id ? "Work" : "Personal", ...people[id], agent: id, model: agents[id].models[0],
  accounts: id ? ["", people[1].email, "", "", "", ""] : [people[0].email, "", "", "", "", ""],
  project: projectNames[id][0], directory: "~/Code", source: 0, trusted: false,
});
type Space = ReturnType<typeof seed>;

function Logo({ name }: { name: string }) {
  return name ? <img alt="" className={/github|opencode|ollama/.test(name) ? "mono" : ""} src={"/" + name} /> : <Key size={22} />;
}
function Sheet({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} onCancel={close} aria-label={title} onClick={e => { if (e.target === ref.current) close(); }}>
    <div className="sheet"><div className="line"><h2>{title}</h2><button className="icon" aria-label="Close" onClick={close}><X /></button></div>{children}</div>
  </dialog>;
}
function App() {
  const [dark, setDark] = useState(params.get("theme") === "dark");
  const [page, go] = useState(initial);
  const [space, setSpace] = useState(seed(0));
  const [saved, save] = useState([seed(1)]);
  const [modal, show] = useState("");
  const [editing, edit] = useState(0);
  const [query, search] = useState("");
  const [url, typeUrl] = useState("");
  const [task, write] = useState("");
  const [sent, send] = useState("");
  const [installed, install] = useState([true, true, false, true, true, true]);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState("Plan");
  const close = () => show("");
  const patch = (data: Partial<Space>) => setSpace(s => ({ ...s, ...data }));
  const { login, label, name, email, agent, model, accounts, project, source } = space;
  const spaceDir = space.directory;
  const repos = projectNames[login === people[1].login ? 1 : 0];
  const choices = source === 1 ? localNames : repos;
  const target = source === 2 ? url.trim().replace(/\/$/, "").split("/").pop()?.replace(/\.git$/, "") ?? "" : project;
  const valid = page === 0 ? label.trim() && name.trim() && email.trim() :
    page === 1 ? accounts[agent] : target && (source !== 2 || /^(https:\/\/|ssh:\/\/|git@).+\/.+/.test(url.trim()));
  const active = agents[agent];
  const picked = agents[editing];

  function identity(person: typeof people[number]) {
    const next = person.login === people[1].login ? 1 : 0;
    patch({
      ...person, source: person.login ? 0 : 1, project: projectNames[next][0],
      label: ["Personal", "Work"].includes(label) ? next ? "Work" : "Personal" : label,
      accounts: login === person.login ? accounts : accounts.map(() => "")
    });
    search(""); close();
  }
  function connect(account: string) {
    patch({ accounts: accounts.map((a, i) => editing === i ? account : a), agent: editing, model: picked.models[0] });
    close();
  }
  function openSpace(next: Space) {
    setSpace(next);
    save(all => [...all.filter(s => s.id !== next.id), next]);
    go(3); close(); write(""); send(""); setMode("Plan");
  }
  function finish() {
    setBusy(true);
    window.setTimeout(() => {
      openSpace({ ...space, project: target, trusted: target === space.project && space.trusted });
      setBusy(false);
    }, source === 1 ? 180 : 700);
  }
  function changeSource(index: number) {
    search("");
    patch({ source: index, project: index === 1 ? localNames[0] : repos[0], trusted: false });
  }
  const glyph = label === "Work" ? <Briefcase /> : <User />;
  const github = <Logo name="github-invertocat.svg" />;
  const selected = <CheckCircle weight="fill" className="ok" size={21} />;
  const reset = () => { setSpace(seed(0)); save([seed(1)]); search(""); typeUrl(""); go(0); close(); install([true, true, false, true, true, true]); };
  const nav = <div className="tools">
    <button className="quiet" onClick={() => show("preview")}>Preview <CaretDown size={13} /></button>
    <button className="icon" aria-label="Switch theme" onClick={() => setDark(!dark)}>{dark ? <Sun /> : <Moon />}</button>
  </div>;

  return <main className={dark ? "dark" : ""}>
    {page < 3 ? <>
      <aside className="art">
        <ScenePlayer className="film" scenes={scenes} step={page} />
        <div className="wordmark" />
        <nav aria-label="Setup progress">{stages.slice(0, 3).map((text, i) => <button key={text} disabled={i > page || busy} aria-current={page === i ? "step" : undefined} onClick={() => go(i)}>
          <span>{i < page ? <Check weight="bold" size={15} /> : i + 1}</span>{text}
        </button>)}</nav>
      </aside>
      <section className="pane">
        {nav}
        <form key={page} onSubmit={e => { e.preventDefault(); if (valid && !busy) page < 2 ? go(page + 1) : finish(); }}>
          <header><h1>{["Create your space", "Connect your agents", "Choose a project"][page]}</h1>
            <p>{["Keep your accounts and projects together on this Mac.", "Choose one to start. You can add more later.", "Open a folder or clone a repository into " + label + "."][page]}</p>
          </header>
          {page === 0 && <>
            <label>Space name<div className="field">{glyph}<input required value={label} onChange={e => patch({ label: e.target.value })} /></div></label>
            <div className="group">GitHub account
              <button type="button" className="field account" onClick={() => show("github")}>
                {github}<span className="grow">{login ? "@" + login : "Local only"}</span>
                {login && <span className="connected"><CheckCircle weight="fill" size={16} />Connected</span>}<CaretDown size={16} />
              </button>
            </div>
            <div className="group">Git commit author
              <div className="rows author">
                <label>Name<input required value={name} onChange={e => patch({ name: e.target.value })} /></label>
                <label>Email<input required type="email" value={email} onChange={e => patch({ email: e.target.value })} /></label>
              </div>
              <small>Applies to commits you make in this space.</small>
            </div>
          </>}
          {page === 1 && <>
            <div className="rows">{agents.map((a, i) => {
              const connected = accounts[i];
              const isDefault = i === agent && !!connected;
              const status = !installed[i] ? "Install" : i === 4 ? "Set up" : i === 5 ? "Add key" : "Sign in";
              return <div key={a.name} className="row">
                <button type="button" className="grow pick" onClick={() => {
                  if (connected) patch({ agent: i, model: isDefault ? model : a.models[0] });
                  else { edit(i); show("agent"); }
                }}>
                  <Logo name={a.logo} /><span className="grow">{a.name}<small>{connected || (!installed[i] ? "Not installed" : i === 4 ? "Ollama detected" : i === 5 ? "Use a hosted model" : "Installed on this Mac")}</small></span>
                  {isDefault ? <span className="connected"><CheckCircle size={16} weight="fill" />Default</span> : connected && "Set default"}
                </button>
                <button type="button" className={connected ? "icon" : "minor"} aria-label={connected ? "Manage " + a.name : status + " " + a.name} onClick={() => { edit(i); show("agent"); }}>{connected ? <CaretRight size={16} /> : status}</button>
              </div>;
            })}</div>
            {accounts[agent] && <label className="line model">Default model
              <select value={model} onChange={e => patch({ model: e.target.value })}>{active.models.map(m => <option key={m}>{m}</option>)}</select>
            </label>}
          </>}
          {page === 2 && <>
            <div className="sources">{["GitHub", "Local folder", "Clone URL"].map((item, i) =>
              <button type="button" key={item} aria-pressed={i === source} onClick={() => !i && !login ? show("github") : changeSource(i)}>
                {[github, <Folder />, <GitFork />][i]}{item}
              </button>)}</div>
            {source === 2 ? <label>Repository URL<div className="field"><GitBranch /><input placeholder="https://github.com/owner/repo" value={url} onChange={e => typeUrl(e.target.value)} /></div></label> :
              <>
                <div className="field search"><MagnifyingGlass /><input type="search" aria-label="Search projects" placeholder={source ? "Find a folder" : "Search repositories"} value={query} onChange={e => search(e.target.value)} /></div>
                <div className="rows repos">{choices.filter(item => item.includes(query.toLowerCase().trim())).map(item =>
                  <button type="button" className="row" key={item} aria-pressed={project === item} onClick={() => patch({ project: item, trusted: false })}>
                    {source ? <Folder /> : <Code />}<span className="grow"><span className="muted">{source ? spaceDir + "/" : login + "/"}</span>{item}</span>
                    {!source && repos.indexOf(item) % 2 === 0 && <LockSimple size={15} className="muted" aria-label="Private" />}
                    {project === item ? selected : <span className="empty" />}
                  </button>)}
                  {!choices.some(item => item.includes(query.toLowerCase().trim())) && <p>No matches. Try a different name.</p>}
                </div>
              </>}
            <button type="button" className="path" onClick={() => show("folder")}><FolderOpen /> {source === 1 ? "Open" : "Clone to"} {spaceDir}/{target}<CaretDown size={14} /></button>
            <small className="note"><ShieldCheck />New folders open restricted. You decide when to trust them.</small>
          </>}
          <div className="actions">
            {page > 0 && <button className="back" type="button" disabled={busy} onClick={() => go(page - 1)}><ArrowLeft />Back</button>}
            <button className="primary" disabled={!valid || busy}>{busy ? "Opening…" : page < 2 ? "Continue" : source === 1 ? "Open project" : "Clone and open"}{!busy && <ArrowRight weight="bold" />}</button>
          </div>
          {!page && <button className="sub" type="button" onClick={() => show("spaces")}>Choose an existing space</button>}
        </form>
      </section>
    </> : <section className="focus">
      <div className="top"><button className="minor" onClick={() => show("spaces")}>{glyph}{label}<CaretDown size={14} /></button>
        <FolderOpen />{project}<span className="muted"><GitBranch /> main</span>{nav}</div>
      <div className="center">
        <div className="wordmark" />
        <h1>{sent ? "Project overview" : "What are we building?"}</h1>
        {sent && <div className="answer"><b>{sent}</b><p>This sample project starts in <code>src/main.tsx</code>. Run <code>npm test</code> to check it. No files changed.</p></div>}
        <div className="composer">
          <textarea aria-label="First task" placeholder={"Ask about " + project + "…"} value={task} onChange={e => write(e.target.value)} />
          <div className="line"><button onClick={() => go(1)}><Logo name={active.logo} />{active.name} · {model}<CaretDown size={14} /></button>
            <button onClick={() => setMode(mode === "Plan" ? "Work" : "Plan")}>{mode}<CaretDown size={14} /></button>
            <button className="run" disabled={!task.trim()} aria-label="Preview first task" onClick={() => { send(task); write(""); }}><ArrowUp weight="bold" /></button>
          </div>
        </div>
        {!sent && <button className="idea" onClick={() => { write("Explain this project and how to run its tests."); setMode("Plan"); }}><Code />Explain this project and how to run its tests<ArrowRight /></button>}
      </div>
      <div className="bottom"><button onClick={() => show("trust")}><ShieldCheck />{space.trusted ? "Trusted folder" : "Restricted folder"}<CaretRight size={13} /></button>
        <span><Laptop /> This Mac</span><span>{login ? "@" + login : "Local only"}</span></div>
    </section>}
    {modal && <Sheet title={({ login: "Sign in with GitHub", github: "GitHub account", agent: picked.name, preview: "First run preview", spaces: "Choose your space", folder: "Choose a location", trust: "Folder trust" } as Record<string, string>)[modal]} close={close}>
      {modal === "preview" && <>
        <p>Try the flow with sample data. All changes stay in this tab.</p>
        {stages.map((s, i) => <button className="choice" key={s} onClick={() => { if (i === 3) openSpace(space); else { go(i); close(); } }}>{i + 1}. {s}{page === i && selected}</button>)}
        <button className="choice" onClick={reset}><ArrowsClockwise />Restart preview</button>
      </>}
      {modal === "github" && <>
        <p>Choose an account for this space. You can also work locally.</p>
        {people.map(p => <button key={p.login} className="choice" onClick={() => identity(p)}>
          {p.login ? github : <Laptop />}<span className="grow">{p.login ? "@" + p.login : "Continue without GitHub"}</span>{login === p.login && selected}
        </button>)}
        <button className="choice" onClick={() => show("login")}><Plus />Sign in with another account</button>
      </>}
      {modal === "login" && <><p>In Klide, GitHub would open in your browser. This preview uses a sample account.</p><button className="primary" onClick={() => identity({ login: "alex-lab", email: "alex@lab.example", name })}>Continue as @alex-lab</button></>}
      {modal === "agent" && <>
        <p>{!installed[editing] ? "Install on this Mac before signing in." : editing === 4 ? "Use a model from the local Ollama server." : editing === 5 ? "Use a sample API connection. No real key is required." : "Choose the login for this space. This demo uses sample accounts."}</p>
        {!installed[editing] ? <button className="primary" onClick={() => install(old => old.map((v, i) => i === editing || v))}>Install {picked.name}</button> :
          (editing >= 4 ? [editing === 4 ? "Ollama on this Mac" : "Preview API key"] : people.slice(0, 2).map(p => p.email)).map(account =>
            <button className="choice" key={account} onClick={() => connect(account)}><Logo name={picked.logo} /><span className="grow">{account}</span>{accounts[editing] === account ? selected : <CaretRight />}</button>)}
        {accounts[editing] && <button className="choice" onClick={() => { patch({ agent: editing, model: picked.models[0] }); close(); }}>Use as default</button>}
      </>}
      {modal === "spaces" && <>
        {saved.map(s => <div key={s.id} className="line"><button className="choice grow" onClick={() => openSpace(s)}>{s.id ? <Briefcase /> : <House />}<span>{s.label}<small>{s.login ? "@" + s.login : "Local"} · {s.project}</small></span></button>
          <button className="minor" onClick={() => { setSpace(s); go(0); close(); }}>Edit</button></div>)}
        <button className="choice" onClick={() => { setSpace({ ...seed(0), id: Date.now(), label: "", accounts: agents.map(() => "") }); go(0); close(); }}><Plus />Add space</button>
      </>}
      {modal === "folder" && ["~/Code", "~/Documents", "~/Projects"].map(dir => <button key={dir} className="choice" onClick={() => { patch({ directory: dir, trusted: false }); close(); }}><Folder />{dir}{spaceDir === dir && selected}</button>)}
      {modal === "trust" && <><p>Trust {project} only if you know its source. Trust allows Git hooks and project programs to run.</p><button className="primary" onClick={() => { openSpace({ ...space, trusted: !space.trusted }); }}>{space.trusted ? "Restrict folder" : "Trust folder"}</button></>}
    </Sheet>}
  </main>;
}
createRoot(document.getElementById("root")!).render(<App />);
