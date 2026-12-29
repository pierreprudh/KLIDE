// PreviewHost — keeps the running apps. Switching conversations remounts the
// AI panel, and an iframe that leaves the page loses its state; so the panes
// live up here, and the conversation on screen only binds to its own: it says
// how much room there is, who answers, and where a review goes. A project that
// runs more than its app gets a tab for each server, every one its own pane.
import { createContext, useContext, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type Dispatch, type KeyboardEvent, type ReactNode, type SetStateAction } from "react";
import { DesignMode } from "../lazySurfaces";
import { CloseIcon, PreviewIcon } from "../../icons";
import { useCloseButton, useShapeSlide } from "../workspace/tabMotion";
import { glidePreview } from "./previewGlide";
import { ask, closeTab, ONE_TAB, portOf, tabLabel, withIcon, withPage, withServers, type PreviewRequest, type PreviewTabs } from "./previewTabs";

type Pane = ComponentProps<typeof DesignMode>;
type Binding = Pick<Pane, "availableWidth" | "onWidth" | "onSend" | "agent">;
type Session = Pick<Pane, "workspaceRoot" | "open" | "right" | "preview" | "expanded"> & {
  key: string;
  pages: PreviewTabs;
  binding?: Binding;
};
type Update = Dispatch<SetStateAction<Session[]>>;
const Sessions = createContext<[Session[], Update] | null>(null);
const noop = () => {};
/** Pages kept alive for conversations that are not on screen. */
const KEPT = 3;

export function PreviewHost({ children }: { children: ReactNode }) {
  const state = useState<Session[]>([]);
  const [sessions, update] = state;
  return <Sessions.Provider value={state}>
    {children}
    {sessions.flatMap(({ key, binding, pages, open: wanted, ...session }) => {
      const patch = (change: Partial<Session>) => update(all => all.map(s => s.key === key ? { ...s, ...change } : s));
      const turn = (next: (pages: PreviewTabs) => PreviewTabs) => update(all => {
        const now = all.find(s => s.key === key)?.pages;
        const then = now && next(now);
        return !then || then === now ? all : all.map(s => s.key === key ? { ...s, pages: then } : s);
      });
      const open = wanted && !!binding;
      // From one conversation's app to another's: a swap in place, as a tab is.
      const swap = sessions.some(s => s.key !== key && s.open && s.binding);
      const row = pages.tabs.length > 1 && <Tabs pages={pages} turn={turn} />;
      return pages.tabs.map(tab => {
        const front = tab.id === pages.active;
        return <DesignMode key={`${key}#${tab.id}`} {...session} sessionKey={tab.pinned ? `${key}#${portOf(tab.pinned)}` : key} agent={binding?.agent}
          open={open && front} behind={open && !front} swap={swap} pinned={tab.pinned} requestPreview={tab.request} tabs={row || undefined}
          availableWidth={binding?.availableWidth} onWidth={front ? binding?.onWidth : undefined} onSend={binding?.onSend ?? noop}
          onPage={(url, title) => turn(p => withPage(p, tab.id, url, title))}
          onIcon={icon => turn(p => withIcon(p, tab.id, icon))}
          onServers={urls => turn(p => withServers(p, urls))}
          onExpanded={expanded => { glidePreview("width"); patch({ expanded }); }}
          onPreview={preview => patch({ preview })}
          onClose={() => patch(CLOSED)} />;
      });
    })}
  </Sessions.Provider>;
}
const CLOSED = { open: false, expanded: false };

/** One tab per server, only when there is more than one page to show. These are
 *  the Workspace strip's tabs, down to its classes: the page's icon stands where
 *  a conversation has its logo, and the × takes its place the same way. */
function Tabs({ pages, turn }: { pages: PreviewTabs; turn: (next: (pages: PreviewTabs) => PreviewTabs) => void }) {
  const closeButton = useCloseButton();
  const row = useRef<HTMLDivElement>(null);
  useShapeSlide(row, String(pages.active));
  const go = (id: number) => turn(p => ({ ...p, active: id }));
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!step || !(e.target as HTMLElement).matches("[role=tab]")) return;
    e.preventDefault();
    const at = pages.tabs.findIndex(t => t.id === pages.active);
    const next = pages.tabs[(at + step + pages.tabs.length) % pages.tabs.length].id;
    go(next);
    // The row on screen changes with the pane: focus follows to the new one.
    requestAnimationFrame(() => document.querySelector<HTMLElement>(".klide-preview-pane:not([inert]) [role=tab][aria-selected=true]")?.focus());
  };
  return (
    <div ref={row} className="klide-preview-tabs" style={{ "--n": pages.tabs.length } as CSSProperties}>
      <div className="klide-ws-group" role="tablist" aria-label="Pages of this project" onKeyDown={onKeyDown}>
        {pages.tabs.map(tab => {
          const label = tabLabel(tab), on = tab.id === pages.active;
          const close = tab.pinned ? () => turn(p => closeTab(p, tab.id)) : undefined;
          return <div key={tab.id} className="klide-ws-tab" role="presentation" data-current={on || undefined}
            onPointerEnter={close && (e => closeButton.wait(e.currentTarget))} onPointerLeave={close && (e => closeButton.hide(e.currentTarget))}
            onAuxClick={close && (e => { if (e.button === 1) { e.preventDefault(); close(); } })}>
            <button type="button" role="tab" aria-selected={on} tabIndex={on ? 0 : -1} title={tab.url ?? tab.pinned}
              className={on ? "klide-ws-run klide-ws-current" : "klide-ws-run"} onClick={() => go(tab.id)}
              onKeyDown={close && (e => { if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); close(); } })}>
              <span className="klide-ws-run-mark" aria-hidden>{tab.icon ? <img src={tab.icon} alt="" width={15} height={15} /> : <PreviewIcon size={15} />}</span>
              <span className="klide-ws-run-title">{label}</span>
              {on && <span className="klide-ws-shape" aria-hidden />}
            </button>
            {close && <button type="button" className="klide-ws-tab-close" aria-label={`Close ${label}`} title="Close tab" onClick={close}><CloseIcon size={10} /></button>}
          </div>;
        })}
      </div>
    </div>
  );
}

export function useConversationPreview(root: string | null | undefined, conversation: string, remote: boolean) {
  const [sessions, update] = useContext(Sessions) ?? [];
  const key = JSON.stringify([root, conversation]);
  const session = remote ? undefined : sessions?.find(s => s.key === key);
  function show(preview: boolean, right: number, request?: PreviewRequest) {
    if (!root || remote) return;
    update?.(all => {
      const before = all.find(s => s.key === key);
      // Opened by hand, it is no longer an agent asking.
      const pages = before?.pages ?? ONE_TAB;
      const quiet = { ...pages, tabs: pages.tabs.map(({ request: _, ...tab }) => tab) };
      return [...all.filter(s => s.key !== key), {
        ...before, key, workspaceRoot: root, open: true, preview, right, pages: request ? ask(pages, request) : quiet,
      }];
    });
  }
  const hide = () => update?.(all => all.map(s => s.key === key ? { ...s, ...CLOSED } : s));
  return { show, hide, open: !!session?.open, sessionKey: session && key };
}

/** The strip's button, pressed while a conversation on screen shows its app. It
 *  reads the panes itself, so resizing one never renders the whole app again. */
export function PreviewToggle({ onToggle }: { onToggle: () => void }) {
  const open = useContext(Sessions)?.[0].some(s => s.binding && s.open) ?? false;
  return (
    <button type="button" className="klide-ws-icon klide-preview-toggle" aria-pressed={open} aria-label="App preview"
      title={`${open ? "Hide" : "Show"} the running app (⌘⇧B)`} onClick={onToggle}>
      <PreviewIcon size={17} />
    </button>
  );
}

export function PreviewBinding({ sessionKey, availableWidth, agent, onWidth, onSend }: Binding & { sessionKey: string }) {
  const update = useContext(Sessions)?.[1];
  const send = useRef(onSend);
  useLayoutEffect(() => { send.current = onSend; });
  useLayoutEffect(() => {
    const binding: Binding = { onWidth, onSend: task => send.current(task) };
    update?.(all => all.map(s => s.key === sessionKey ? { ...s, binding } : s));
    // StrictMode binds, unbinds and binds again on first mount: letting go in a
    // microtask means the second binding is already there.
    return () => queueMicrotask(() => update?.(all => {
      const leaving = all.find(s => s.binding?.onSend === binding.onSend);
      if (!leaving) return all;
      const rest = [...all.filter(s => s !== leaving), { ...leaving, binding: undefined }];
      const keep = rest.filter(s => !s.binding).slice(-KEPT);
      return rest.filter(s => s.binding || keep.includes(s));
    }));
  }, [sessionKey, update, onWidth]);
  useLayoutEffect(() => {
    update?.(all => all.map(s => s.key === sessionKey && s.binding
      ? { ...s, binding: { ...s.binding, availableWidth, agent } } : s));
  }, [sessionKey, update, availableWidth, agent, onWidth]);
  return null;
}
