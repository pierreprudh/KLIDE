import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  ArrowLeftIcon, ArrowRightIcon, CheckIcon, CloseIcon, SuccessIcon, CodeIcon, FolderIcon,
  FolderOpenIcon, GitForkIcon, LockIcon, SearchIcon, ShieldCheckIcon, UserIcon,
} from "../icons";
import { cloneProject, githubAccounts, githubRepositories, type Repository } from "../ipc/git";
import { errMessage } from "../errors";
import { morph } from "../morph";
import type { Space } from "../spaces";
import { ScenePlayer } from "./ScenePlayer";
import { SelectMenu } from "./SelectMenu";
import { LocalModelSetup, useLocalChoice } from "./LocalModelSetup";
import { SpaceAgents } from "./SpaceAgents";
import "./spaceSetup.css";
import "./githubLogin.css";

/** One picture per step, all of them water. */
const scenes = ["stones", "swell", "shoreline"] as const;
const GitHubLogin = lazy(() => import("./settings/MachineSetupSession"));
const steps = ["Your space", "Agents", "Projects"];
const sources = ["GitHub", "Local folder", "Clone URL"] as const;
type Source = typeof sources[number];

type Props = {
  initial?: Space;
  first: boolean;
  username: string;
  busy: boolean;
  error: string;
  onCancel: () => void;
  onOpenFolder: () => void;
  onDone: (space: Space, root: string) => Promise<void>;
};

/** Grows and shrinks to its content, so what sits below glides instead of
 *  jumping — when the source changes, and when repositories arrive. */
function Glide({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const fit = () => { box.current!.style.height = inner.current!.offsetHeight + "px"; };
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(inner.current!);
    return () => watch.disconnect();
  }, []);
  return <div className="glide" ref={box}><div ref={inner}>{children}</div></div>;
}

function GitHubDialog({ finish }: { finish: (success: boolean, output: string) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="klide-github-login" aria-labelledby="github-login-title" onCancel={() => finish(false, "")}>
    <button className="github-login-close" type="button" aria-label="Cancel GitHub sign-in" onClick={() => finish(false, "")}>
      <CloseIcon size={18} />
    </button>
    <header>
      <span className="github-login-mark" aria-hidden="true" />
      <h2 id="github-login-title">Sign in to GitHub</h2>
    </header>
    <Suspense fallback={<p role="status">Opening GitHub…</p>}>
      <GitHubLogin localGitHub machineId="" action="gitHub" workspaceRoot={null} onDone={finish} />
    </Suspense>
  </dialog>;
}

export default function SpaceSetup({ initial, first, username, busy, error, onCancel, onOpenFolder, onDone }: Props) {
  const [space, setSpace] = useState<Space>(() => initial ?? {
    id: crypto.randomUUID(), name: first ? "Personal" : "Work", github: "", email: "", folders: [],
  });
  const change = (patch: Partial<Space>) => setSpace(s => ({ ...s, ...patch }));
  const [step, setStep] = useState(0);
  // Between steps the title, the content and the buttons move. A choice inside
  // a step also slides its own mark (spaceSetup.css, data-morph).
  const root = useRef<HTMLElement>(null);
  const move = (kind: "step" | "pick", update: () => void) => {
    if (root.current) root.current.dataset.morph = kind;
    morph(update);
  };
  const pick = useCallback((update: () => void) => move("pick", update), []);
  const local = useLocalChoice(space, change, update => move("step", update));
  const localView = step === 1 && local.active;
  const go = (next: number) => {
    if (next === step) return;
    // The last step opens with its button dimmed: that one must fade.
    root.current?.toggleAttribute("data-solid", next < 2 && step < 2);
    move("step", () => {
      if (localView && next === 0) local.leave();
      setStep(next);
    });
  };
  const [logins, setLogins] = useState<string[]>([]);
  const [signIn, setSignIn] = useState(false);
  const [source, setSource] = useState<Source>("Local folder");
  const [path, setPath] = useState(initial?.lastRoot || initial?.folders[0] || "");
  const [url, setUrl] = useState("");
  const [repo, chooseRepo] = useState("");
  const [query, search] = useState("");
  const [repos, setRepos] = useState<Repository[]>([]);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [retry, refresh] = useState(0);
  const [notice, setNotice] = useState("");
  const [cloning, setCloning] = useState(false);
  const [ready, setReady] = useState(!initial?.provider);
  const [author, setAuthor] = useState<string | undefined>(initial?.author);
  const pane = useRef<HTMLElement>(null);
  useEffect(() => { pane.current?.scrollTo(0, 0); }, [step, localView, local.browsing]);
  const chosen = useRef(false);
  const blocked = busy || cloning;
  const remote = source === "GitHub" ? (repo && "https://github.com/" + repo + ".git") : url.trim();
  const validProject = source === "Local folder" ? !!path : !!remote;
  const action = blocked ? "Opening…" :
    step === 2 ? (source === "Local folder" ? "Open project" : "Clone and open") :
      step === 1 && !space.provider ? "Choose later" : "Continue";
  const canContinue = !blocked && (step !== 2 || validProject) && (step !== 1 || !space.provider || ready);
  const matches = repos.filter(r => r.full_name.toLowerCase().includes(query.trim().toLowerCase()));

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !blocked && !signIn && !document.querySelector("dialog[open]")) {
        if (localView) local.back();
        else onCancel();
      }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [blocked, signIn, onCancel, localView, local.back]);

  function pickLogin(login: string) {
    chosen.current = true;
    change({ github: login });
    chooseRepo(""); search(""); setRepos([]); setMore(false); setPage(1);
    setSource(login && !path ? "GitHub" : "Local folder");
  }

  useEffect(() => {
    let live = true;
    void githubAccounts().then(view => {
      if (!live) return;
      setLogins(view.logins);
      if (!chosen.current && !initial) pickLogin(view.pinned || view.active || "");
    }).catch(e => { if (live) setNotice(errMessage(e)); });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    if (step !== 2 || source !== "GitHub" || !space.github) return;
    let live = true;
    setLoading(true); setNotice("");
    void githubRepositories(space.github, page).then(next => {
      if (!live) return;
      setRepos(old => page === 1 ? next : [...new Map([...old, ...next].map(r => [r.full_name, r])).values()]);
      setMore(next.length === 100);
    }).catch(e => { if (live) setNotice(errMessage(e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [step, source, space.github, page, retry]);

  async function pickFolder() {
    try {
      const picked = await open({ directory: true, title: "Open a project" });
      if (typeof picked === "string") setPath(picked);
    } catch (e) { setNotice(errMessage(e)); }
  }

  async function next() {
    if (localView || !canContinue) return;
    setNotice("");
    if (step === 0 && space.email && !(author ?? username).trim()) {
      setNotice("Enter a name to use with this commit email.");
      return;
    }
    if (step < 2) { go(step + 1); return; }
    setCloning(true);
    try {
      let root = path;
      if (source !== "Local folder") {
        const parent = await open({ directory: true, title: "Choose where to clone the repository" });
        if (typeof parent !== "string") return;
        const login = remote.startsWith("https://github.com/") ? space.github : undefined;
        root = await cloneProject(remote, parent, login);
        // Keep a successful clone available if a subsequent login switch fails.
        setPath(root); setSource("Local folder");
      }
      await onDone({ ...space, name: space.name.trim(), author: (author ?? username).trim(), email: space.email.trim() }, root);
    } catch (e) { setNotice(errMessage(e)); }
    finally { setCloning(false); }
  }

  return <>
    <main className="klide-setup" ref={root}>
      <aside className="art">
        <ScenePlayer className="film" scenes={scenes} step={step} />
        <nav aria-label="Setup progress">{steps.map((text, i) =>
          <button key={text} data-upcoming={i > step || undefined} disabled={i > step || blocked} aria-current={step === i ? "step" : undefined} onClick={() => localView && i === 1 ? local.back() : go(i)}>
            <span>{i < step ? <CheckIcon size={15} /> : i + 1}</span>{text}
          </button>)}</nav>
      </aside>
      <section className="pane" ref={pane}>
        <form key={step} data-local={localView || undefined} data-step={step} onSubmit={e => { e.preventDefault(); void next(); }} inert={blocked}>
          {!localView && <header><h1>{[initial ? "Edit your space" : "Create your space", "Connect your agents", "Choose a project"][step]}</h1>
            <p>{["Keep your accounts and projects together on this Mac.", "Choose one to start. You can add more later.", "Open a folder or clone a repository into " + space.name + "."][step]}</p>
          </header>}
          {localView ? <LocalModelSetup local={local} space={space} change={change} onContinue={() => go(2)} /> : <>
          <div className="body">
          {step === 0 && <>
            <label>Space name<div className="field"><UserIcon /><input required pattern=".*\S.*" value={space.name} onChange={e => change({ name: e.target.value })} /></div></label>
            <div className="group">
              <label>GitHub account
                <div className="field account"><img src="/github-invertocat.svg" alt="" className="mono" />
                  <SelectMenu label="GitHub account" value={space.github} onChange={pickLogin} options={[
                    { value: "", label: "Use Mac default", hint: "Optional" },
                    ...Array.from(new Set([...logins, space.github])).filter(Boolean).map(login => ({ value: login, label: "@" + login })),
                  ]} />
                </div>
              </label>
              <button className="quiet" type="button" onClick={() => setSignIn(true)}>{logins.length ? "Add GitHub account" : "Sign in to GitHub"}</button>
            </div>
            <div className="group">Git commit author
              <div className="rows author">
                <label>Name<input value={author ?? username} required={!!space.email} pattern="[^&lt;&gt;]*" onChange={e => setAuthor(e.target.value)} /></label>
                <label>Email<input value={space.email} type="email" placeholder="Use Git defaults" onChange={e => change({ email: e.target.value })} /></label>
              </div>
              <small>Enter an email to use this author in Git Review. Otherwise Git keeps its defaults.</small>
            </div>
          </>}
          {step === 1 && <SpaceAgents space={space} change={change} pick={pick} onReady={setReady} onLocal={local.open} />}
          {step === 2 && <>
            <div className="sources" style={{ "--at": sources.indexOf(source) } as CSSProperties}>{sources.map((item, i) => <button type="button" key={item} aria-pressed={source === item}
              onClick={() => { setNotice(""); setSource(item); }}>
              {[<img alt="" className="mono" src="/github-invertocat.svg" />, <FolderIcon />, <GitForkIcon />][i]}{item}
            </button>)}</div>
            <Glide><div className="source" key={source}>
            {source === "Local folder" && <>
              {space.folders.map(f => <button type="button" key={f} className="path" aria-pressed={path === f} onClick={() => { setPath(f); }}>
                <FolderIcon />{f}{path === f && <SuccessIcon className="ok" />}
              </button>)}
              {path && !space.folders.includes(path) && <span className="path"><FolderOpenIcon />{path}</span>}
              <button type="button" className="field account" onClick={pickFolder}><FolderOpenIcon />{path ? "Choose another folder…" : "Choose a folder…"}</button>
            </>}
            {source === "Clone URL" && <label>Repository URL<div className="field"><GitForkIcon />
              <input required value={url} placeholder="https://github.com/owner/project" onChange={e => setUrl(e.target.value)} />
            </div></label>}
            {source === "GitHub" && (space.github ? <>
              <div className="field search"><SearchIcon /><input type="search" aria-label="Search repositories" placeholder="Search loaded repositories" value={query} onChange={e => search(e.target.value)} /></div>
              <div className="rows repos">{matches.map(item => <button key={item.full_name} className="row" type="button"
                aria-pressed={repo === item.full_name} onClick={() => { chooseRepo(item.full_name); }}>
                <CodeIcon /><span className="grow">{item.full_name}</span>
                {item.private && <span role="img" aria-label="Private"><LockIcon size={15} /></span>}
                {repo === item.full_name ? <SuccessIcon className="ok" /> : <span className="empty" />}
              </button>)}
                {!matches.length && !loading && <p>No matching repositories.</p>}
                {loading ? <p role="status">Loading repositories…</p> : notice ?
                  <button className="quiet" type="button" onClick={() => refresh(n => n + 1)}>Retry</button> :
                  more && <button className="quiet" type="button" onClick={() => setPage(n => n + 1)}>Load more</button>}
              </div>
              {repo && <small>Clone {repo} as @{space.github}</small>}
            </> : <button type="button" className="minor" onClick={() => go(0)}>Choose a GitHub account</button>)}
            </div></Glide>
            <small className="note"><ShieldCheckIcon />New folders open restricted. You decide when to trust them.</small>
          </>}
          </div>
          {(notice || error) && <small role="alert">{notice || error}</small>}
          <div className="actions">
            {step > 0 && <button className="back" type="button" onClick={() => { setNotice(""); go(step - 1); }}><ArrowLeftIcon />Back</button>}
            <button type="submit" className="primary" disabled={!canContinue}>
              {action}<ArrowRightIcon />
            </button>
          </div>
          {step === 0 && <button className="sub" type="button" onClick={onCancel}>Choose a space</button>}
          {first && !step && <button type="button" className="sub" onClick={onOpenFolder}>Open a folder without setup</button>}
          </>}
        </form>
      </section>
    </main>
    {signIn && <GitHubDialog finish={(success, output) => {
      setSignIn(false);
      if (!success) { setNotice(output ? (output.includes("brew install") ? output : "GitHub sign-in failed. Try again.") : ""); return; }
      void githubAccounts().then(view => { setLogins(view.logins); pickLogin(view.active || ""); setNotice(""); }).catch(e => setNotice(errMessage(e)));
    }} />}
  </>;
}
