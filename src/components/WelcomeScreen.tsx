// Welcome keeps the keyboard chooser. New installations start in setup.
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { ScenePlayer } from "./ScenePlayer";
import { dealScenes } from "./brandScenes";
import { SETTINGS, useSetting } from "../settingsStore";
import { ContextMenu } from "./ContextMenu";
import { useUserInfo } from "../hooks/useUserInfo";
import { SettingsIcon } from "../icons";
import { loadSpaces, type Space } from "../spaces";
import { activateSpace, findSpaceProject, folderIsGone } from "../activateSpace";
import { notify } from "../toast";
import { errMessage } from "../errors";

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

const SpaceSetup = lazy(() => import("./SpaceSetup"));

type Props = {
  recentFolders: string[];
  onOpenFolder: () => void;
  onOpenRecent: (path: string, space: Space) => void;
  onOpenSettings: () => void;
};

export function WelcomeScreen({ recentFolders, onOpenFolder, onOpenRecent, onOpenSettings }: Props) {
  const { githubLogin, username } = useUserInfo();
  const [stored] = useState(loadSpaces);
  const fresh = !stored.length && !recentFolders.length;
  const [editing, setEditing] = useState<Space | "new" | null>(fresh ? "new" : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [kept] = useSetting(SETTINGS.welcomeScene);
  const scenes = useMemo(() => (kept === "shuffle" ? dealScenes() : [kept]), [kept]);
  const spaces: Space[] = stored.length ? stored : [
    { id: "personal", name: "Personal", github: githubLogin, email: "", folders: recentFolders },
  ];

  async function enter(space: Space, selected?: string) {
    setError("");
    setBusy(true);
    let root: string | null | undefined = selected;
    try {
      // A deleted project must not lock its space: open the next one that
      // still exists, or ask for a folder.
      const { root: found, gone } = selected ? { root: selected } : await findSpaceProject(space);
      root = found ?? await openDialog({
        directory: true,
        title: gone ? `${folderName(gone)} no longer exists. Choose a project for ${space.name}` : "Open a project in " + space.name,
      });
      if (typeof root !== "string") {
        if (gone) setError(`${folderName(gone)} no longer exists. Click ${space.name} to choose another folder.`);
        return;
      }
      const next = await activateSpace(space, root, fresh ? [] : spaces);
      onOpenRecent(root, next);
      if (found && gone) notify(`${folderName(gone)} no longer exists, so ${folderName(root)} opened instead.`);
    } catch (e) {
      setError(root && folderIsGone(e) ? `${folderName(root)} no longer exists. Choose another folder.` : errMessage(e));
    } finally { setBusy(false); }
  }

  if (editing) return (
    <Suspense fallback={<div role="status">Opening setup…</div>}>
      <SpaceSetup initial={editing === "new" ? undefined : editing}
        first={fresh} username={username} busy={busy} error={error}
        onCancel={() => { setError(""); setEditing(null); }}
        onOpenFolder={onOpenFolder} onDone={enter} />
    </Suspense>
  );

  return (
    <div className="klide-welcome klide-welcome--split">
      <div className="klide-welcome-stage ks-stage">
        <div className="klide-welcome-card is-photo">
          <ScenePlayer className="klide-welcome-scenes" scenes={scenes} />
        </div>
      </div>
      <Chooser spaces={spaces} onEnter={enter} busy={busy} error={error}
        onAdd={() => { setError(""); setEditing("new"); }}
        onEdit={s => { setError(""); setEditing(s); }} onOpenSettings={onOpenSettings} />
    </div>
  );
}

/* ───────────────────────────────────────────────────────── chooser ── */

function Chooser({
  spaces,
  onEnter,
  onAdd,
  onOpenSettings,
  onEdit,
  error,
  busy,
}: {
  spaces: Space[];
  onEnter: (space: Space) => void;
  onAdd: () => void;
  onOpenSettings: () => void;
  onEdit: (space: Space) => void;
  error: string;
  busy: boolean;
}) {
  const slots = spaces.length + 1;
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const [active, setActive] = useState(0);
  const [opening, setOpening] = useState<Space | null>(null);
  // Two doors into setup, one menu between them: right-clicking a face is the
  // shortcut (nothing on screen advertises it), and the foot's "Edit a
  // space…" is the one a pointer, a Tab and a screen reader can all reach.
  const [faceMenu, setFaceMenu] = useState<{ x: number; y: number; space: Space; kbd: boolean } | null>(null);
  const [pickMenu, setPickMenu] = useState<{ x: number; y: number } | null>(null);
  const leaving = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(leaving.current), []);

  function open(ix: number) {
    const space = spaces[ix];
    if (!space || opening || busy) return;
    setActive(ix);
    setOpening(space);
    // The rest of the screen fades, then the chosen face — then the
    // workspace takes over (timings in tokens.css, `.ks-pane[data-opening]`).
    const leave = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 440;
    leaving.current = window.setTimeout(() => {
      setOpening(null);
      onEnter(space);
    }, leave);
  }

  function move(to: number) {
    const ix = (to + slots) % slots;
    setActive(ix);
    refs.current[ix]?.focus();
  }

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (opening || busy || faceMenu || pickMenu || (e.target as HTMLElement)?.closest("dialog")) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable]")) return;
      // Physical keys (e.code), so ⌘1 works on AZERTY too.
      if (e.metaKey && /^Digit[1-9]$/.test(e.code)) {
        const ix = Number(e.code.slice(5)) - 1;
        if (ix < spaces.length) { e.preventDefault(); open(ix); }
        return;
      }
      if (e.metaKey && e.code === "KeyN") { e.preventDefault(); onAdd(); return; }
      if (e.metaKey && e.code === "Comma") { e.preventDefault(); onOpenSettings(); return; }
      if (e.metaKey || e.altKey || e.ctrlKey) return;
      // Shift+F10 (and the ContextMenu key) is what a right-click gives you
      // from a keyboard: the same menu, hung under the focused face.
      if ((e.shiftKey && e.key === "F10") || e.key === "ContextMenu") {
        e.preventDefault();
        const space = spaces[active];
        const rect = refs.current[active]?.getBoundingClientRect();
        if (space && rect) setFaceMenu({ x: rect.left + rect.width / 2, y: rect.bottom + 6, space, kbd: true });
        return;
      }
      const cols = 3;
      if (e.key === "ArrowRight") { e.preventDefault(); move(active + 1); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); move(active - 1); }
      else if (e.key === "ArrowDown" && active + cols < slots) { e.preventDefault(); move(active + cols); }
      else if (e.key === "ArrowUp" && active - cols >= 0) { e.preventDefault(); move(active - cols); }
      else if (e.key === "Enter" && (document.activeElement === document.body || !document.activeElement)) {
        e.preventDefault();
        if (active < spaces.length) open(active); else onAdd();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <div className="klide-welcome-pane ks-pane" inert={busy || !!opening} data-opening={opening ? true : undefined}>
      <div className="ks">
        <div className="ks-mark" role="img" aria-label="Klide" />
        <h1 className="klide-welcome-title ks-title">
          Choose your space
        </h1>

        <div
          className="ks-people"
          role="radiogroup"
          aria-label="Spaces"
          data-two-rows={spaces.length >= 3 || undefined}
        >
          {spaces.map((space, i) => (
            <button
              key={space.id}
              ref={(el) => { refs.current[i] = el; }}
              type="button"
              role="radio"
              aria-checked={i === active}
              aria-keyshortcuts={i < 9 ? `Meta+${i + 1}` : undefined}
              tabIndex={i === active ? 0 : -1}
              className="ks-person"
              data-on={i === active || undefined}
              onFocus={() => setActive(i)}
              onClick={() => open(i)}
              onContextMenu={event => {
                if (opening || busy) return;
                event.preventDefault();
                event.stopPropagation();
                setActive(i);
                setFaceMenu({ x: event.clientX, y: event.clientY, space, kbd: false });
              }}
            >
              <Face space={space} />
              <span className="ks-name">{space.name}</span>
              <span className="ks-detail">{space.github ? `@${space.github}` : " "}</span>
            </button>
          ))}
          <button
            ref={(el) => { refs.current[spaces.length] = el; }}
            type="button"
            className="ks-person"
            tabIndex={active === spaces.length ? 0 : -1}
            aria-keyshortcuts="Meta+N"
            onFocus={() => setActive(spaces.length)}
            onClick={onAdd}
          >
            <span className="ks-face ks-face-add" aria-hidden>
              <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
            </span>
            <span className="ks-name">Add space</span>
            <span className="ks-detail">{" "}</span>
          </button>
        </div>

        {error && <p role="alert" style={{ color: "var(--danger)", marginTop: 16 }}>{error}</p>}
        <p className="visual-sr-only" aria-live="polite">{opening ? <>Opening {opening.name}</> : null}</p>
      </div>

      <footer className="ks-foot">
        <span className="ks-meta">
          <button type="button" className="ks-settings" aria-keyshortcuts="Meta+Comma" onClick={onOpenSettings}>
            <SettingsIcon size={16} />
            Settings
          </button>
          <button
            type="button"
            className="ks-edit"
            aria-haspopup="menu"
            aria-expanded={pickMenu ? true : undefined}
            onClick={event => {
              const rect = event.currentTarget.getBoundingClientRect();
              setPickMenu({ x: rect.left, y: rect.top - 6 });
            }}
          >
            Edit a space…
          </button>
        </span>
        <span className="ks-keys">
          <button type="button" className="klide-welcome-kbd ks-arrow" aria-label="Previous space" tabIndex={-1} onClick={() => move(active - 1)}>←</button>
          <button type="button" className="klide-welcome-kbd ks-arrow" aria-label="Next space" tabIndex={-1} onClick={() => move(active + 1)}>→</button>
        </span>
      </footer>

      {faceMenu && (
        <ContextMenu
          x={faceMenu.x}
          y={faceMenu.y}
          fromKeyboard={faceMenu.kbd}
          items={[{ type: "item", label: "Edit space…", onSelect: () => onEdit(faceMenu.space) }]}
          onClose={() => setFaceMenu(null)}
        />
      )}
      {pickMenu && (
        <ContextMenu
          x={pickMenu.x}
          y={pickMenu.y}
          placement="above"
          items={spaces.map(space => ({
            type: "item" as const,
            label: space.name,
            onSelect: () => onEdit(space),
          }))}
          onClose={() => setPickMenu(null)}
        />
      )}
    </div>
  );
}

/** The GitHub picture when there is one; the initial otherwise. Asked for at
 *  three times its 136 px box so it stays sharp on Retina and at hover scale. */
function Face({ space }: { space: Space }) {
  const url = space.github ? `https://github.com/${space.github}.png?size=420` : "";
  const [failed, setFailed] = useState(false);
  return (
    <span className="ks-face">
      {url && !failed ? (
        <img className="ks-face-img" src={url} alt="" draggable={false} onError={() => setFailed(true)} />
      ) : (
        space.name.slice(0, 1).toUpperCase()
      )}
    </span>
  );
}
