// PreviewHost — keeps the running apps. Switching conversations remounts the
// AI panel, and an iframe that leaves the page loses its state; so the panes
// live up here, and the conversation on screen only binds to its own: it says
// how much room there is, who answers, and where a review goes. A project that
// runs more than its app gets a tab for each server, every one its own pane, and
// a pull request opened from the conversation has its tab in the same row.
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type Dispatch, type KeyboardEvent, type ReactNode, type SetStateAction } from "react";
import { DesignMode, PrPane } from "../lazySurfaces";
import { CloseIcon, PreviewIcon, PullRequestIcon } from "../../icons";
import type { PullRequestRef } from "../../pullRequest";
import { useCloseButton, useShapeSlide } from "../workspace/tabMotion";
import { glidePreview } from "./previewGlide";
import { ask, askPullRequest, closeTab, ONE_TAB, portOf, showsApp, showsPullRequest, tabAddress, tabLabel, withApp, withIcon, withPage, withServers, withTitle, type PreviewRequest, type PreviewTabs } from "./previewTabs";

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
/** Apart from the panes, so asking for it never renders the strip again. */
const Beside = createContext<() => void>(noop);
/** Bring an expanded preview back beside its conversation. */
export const usePreviewBeside = () => useContext(Beside);
/** Pages kept alive for conversations that are not on screen. */
const KEPT = 3;

export function PreviewHost({ children }: { children: ReactNode }) {
  const state = useState<Session[]>([]);
  const [sessions, update] = state;
  const beside = useCallback(() => {
    if (!("previewWide" in document.documentElement.dataset)) return;
    glidePreview("width");
    update(all => all.map(s => s.binding && s.expanded ? { ...s, expanded: false } : s));
  }, [update]);
  // Expanded, it has the conversation's place, and the strip shows that.
  const wide = sessions.some(s => s.open && s.binding && s.expanded);
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute("data-preview-wide", wide);
    return () => document.documentElement.removeAttribute("data-preview-wide");
  }, [wide]);
  return <Sessions.Provider value={state}>
    <Beside.Provider value={beside}>{children}</Beside.Provider>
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
      const row = <>
        <Tabs pages={pages} turn={turn} onClose={() => patch(CLOSED)} />
        <button type="button" className="klide-ws-icon klide-preview-close" aria-label="Close the preview" title="Close the preview (⌘⇧B)" onClick={() => patch(CLOSED)}><CloseIcon size={14} /></button>
      </>;
      return pages.tabs.map(tab => {
        const front = tab.id === pages.active;
        if (tab.pr) return <PrPane key={`${key}#${tab.pr.repo}#${tab.pr.number}`} workspaceRoot={session.workspaceRoot} right={session.right} expanded={session.expanded} pr={tab.pr} agent={binding?.agent}
          open={open && front} behind={open && !front} swap={swap} tabs={row}
          availableWidth={binding?.availableWidth} onWidth={front ? binding?.onWidth : undefined} onSend={binding?.onSend ?? noop}
          onTitle={title => turn(p => withTitle(p, tab.id, title))}
          onExpanded={expanded => { glidePreview("width"); patch({ expanded }); }} />;
        return <DesignMode key={`${key}#${tab.id}`} {...session} sessionKey={tab.pinned ? `${key}#${portOf(tab.pinned)}` : key} conversation={key} agent={binding?.agent}
          open={open && front} behind={open && !front} swap={swap} pinned={tab.pinned} requestPreview={tab.request} tabs={row}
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

/** The preview's tab stands on its card as a conversation's does, and there is
 *  one for every server. These are the Workspace strip's tabs, down to its
 *  classes: the page's icon stands where a conversation has its logo, and the ×
 *  takes its place the same way. */
function Tabs({ pages, turn, onClose }: { pages: PreviewTabs; turn: (next: (pages: PreviewTabs) => PreviewTabs) => void; onClose: () => void }) {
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
    <div ref={row} className="klide-preview-tabs" data-one={pages.tabs.length === 1 || undefined} data-tauri-drag-region style={{ "--n": pages.tabs.length } as CSSProperties}>
      <div className="klide-ws-group" role="tablist" aria-label="Pages of this project" onKeyDown={onKeyDown}>
        {pages.tabs.map(tab => {
          const label = tabLabel(tab), on = tab.id === pages.active;
          const close = () => pages.tabs.length > 1 ? turn(p => closeTab(p, tab.id)) : onClose();
          return <div key={tab.id} className="klide-ws-tab" role="presentation" data-current={on || undefined}
            onPointerEnter={e => closeButton.wait(e.currentTarget)} onPointerLeave={e => closeButton.hide(e.currentTarget)}
            onAuxClick={e => { if (e.button === 1) { e.preventDefault(); close(); } }}>
            <button type="button" role="tab" aria-selected={on} tabIndex={on ? 0 : -1} title={tabAddress(tab)}
              className={on ? "klide-ws-run klide-ws-current" : "klide-ws-run"} onClick={() => go(tab.id)}
              onKeyDown={e => { if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); close(); } }}>
              <span className="klide-ws-run-mark" aria-hidden>{tab.icon ? <img src={tab.icon} alt="" width={15} height={15} /> : tab.pr ? <PullRequestIcon size={15} /> : <PreviewIcon size={15} />}</span>
              <span className="klide-ws-run-title">{label}</span>
              {on && <span className="klide-ws-shape" aria-hidden />}
            </button>
            <button type="button" className="klide-ws-tab-close" aria-label={`Close ${label}`} title="Close tab" onClick={close}><CloseIcon size={10} /></button>
          </div>;
        })}
      </div>
    </div>
  );
}

export function useConversationPreview(root: string | null | undefined, conversation: string, remote: boolean) {
  const [sessions, update] = useContext(Sessions) ?? [];
  const key = JSON.stringify([root, conversation]);
  // The app runs on this Mac; a pull request is on GitHub, wherever the work is.
  const found = sessions?.find(s => s.key === key);
  const session = remote && found && showsApp(found.pages) ? undefined : found;
  function reveal(right: number, next: (pages?: PreviewTabs) => PreviewTabs, preview?: boolean) {
    update?.(all => {
      const before = all.find(s => s.key === key);
      return [...all.filter(s => s.key !== key).map(s => s.binding && s.open ? { ...s, ...CLOSED } : s), {
        ...before, key, workspaceRoot: root ?? "", open: true, preview: preview ?? before?.preview ?? true, right, pages: next(before?.pages),
      }];
    });
  }
  function show(preview: boolean, right: number, request?: PreviewRequest) {
    if (!root || remote) return;
    reveal(right, before => {
      if (request) return ask(before ?? ONE_TAB, request);
      // Opened by hand, it is no longer an agent asking.
      const pages = before ? withApp(before) : ONE_TAB;
      return { ...pages, tabs: pages.tabs.map(({ request: _, ...tab }) => tab) };
    }, preview);
  }
  const showPullRequest = (pr: PullRequestRef, right: number) => reveal(right, before => askPullRequest(before, pr));
  // There is one place for a preview: in a split it may be the other half's.
  const onScreen = sessions?.some(s => s.open && s.binding) ?? false;
  const hide = () => update?.(all => all.map(s => s.key === key || s.binding ? { ...s, ...CLOSED } : s));
  const opened = session?.pages.tabs.map(tab => tab.url) ?? [];
  /** The pull request on screen, if one is. */
  const pullRequest = session?.open ? showsPullRequest(session.pages) : undefined;
  /** The app has a tab in the open pane. */
  const appOpen = !!session?.open && showsApp(session.pages);
  return { show, showPullRequest, hide, open: !!session?.open, appOpen, pullRequest, onScreen, opened, sessionKey: session && key };
}

/** The preview's mark in the conversation's corner, with the plan's and the
 *  result's, while the project has an app running. Open, the preview is a card,
 *  and the mark is gone until the card closes. */
export function PreviewMark({ shown, onOpen }: { shown: boolean; onOpen: () => void }) {
  return <PaneMark shown={shown} label="App preview" title="Show the running app (⌘⇧B)" onOpen={onOpen}><PreviewIcon size={15} /></PaneMark>;
}

/** The same for the open pull request this conversation worked on. */
export function PullRequestMark({ number, onOpen }: { number: number | null; onOpen: () => void }) {
  // Leaving, it still says which one it was.
  const last = useRef(number);
  if (number !== null) last.current = number;
  return <PaneMark shown={number !== null} label={`Pull request #${last.current}`} title={`Show pull request #${last.current}`} onOpen={onOpen}><PullRequestIcon size={15} /></PaneMark>;
}

function PaneMark({ shown, label, title, onOpen, children }: { shown: boolean; label: string; title: string; onOpen: () => void; children: ReactNode }) {
  return (
    <div className="klide-preview-mark" data-shown={shown || undefined}>
      <button type="button" className="klide-result-mark" aria-label={label} title={title} onClick={onOpen}>{children}</button>
    </div>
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
