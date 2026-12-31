// The tabs of one app preview: the project's app, and one more for each other
// server the project runs (Storybook, docs, an admin). A server is its port,
// since `localhost`, `127.0.0.1` and `[::1]` are the same machine. A pull request
// opened from the conversation has a tab in the same row.
import { pullRequestUrl, samePullRequest, type PullRequestRef } from "../../pullRequest";

export type PreviewRequest = { url: string | null; fromAgent?: boolean };
export type PreviewTab = {
  id: number;
  /** The server this tab was opened for. The app's own tab has none. */
  pinned?: string;
  /** The pull request this tab shows, instead of a page. */
  pr?: PullRequestRef;
  /** The page it shows, once one loaded. */
  url?: string;
  title?: string;
  /** The page's own icon, as a data URL. */
  icon?: string;
  /** What it was last asked to show. */
  request?: PreviewRequest;
};
export type PreviewTabs = { tabs: PreviewTab[]; active: number; /** Ports the user closed. */ closed: string[]; /** The app's own port, while its tab is closed. */ app?: string | null };

export const ONE_TAB: PreviewTabs = { tabs: [{ id: 0 }], active: 0, closed: [] };

/** The project's app, as opposed to its other servers and to a pull request. */
const isApp = (tab: PreviewTab) => !tab.pinned && !tab.pr;

export function portOf(url: string | undefined): string | null {
  if (!url) return null;
  try { return new URL(url.includes("://") ? url : `http://${url}`).port || "80"; } catch { return null; }
}
const shows = (tab: PreviewTab) => portOf(tab.url ?? tab.pinned);
const edit = (state: PreviewTabs, id: number, change: Partial<PreviewTab>): PreviewTabs =>
  ({ ...state, tabs: state.tabs.map(t => t.id === id ? { ...t, ...change } : t) });
const added = (tabs: PreviewTab[], tab: Omit<PreviewTab, "id">) => [...tabs, { ...tab, id: Math.max(...tabs.map(t => t.id)) + 1 }];

/** Show `request` where it belongs: the tab already on that server, the app's
 *  tab while it is still empty, or a new one. */
export function ask(state: PreviewTabs, request: PreviewRequest): PreviewTabs {
  const front = state.tabs.find(t => t.id === state.active);
  if (!request.url) {
    const pages = front?.pr ? withApp(state) : state;
    return edit(pages, pages.active, { request });
  }
  const port = portOf(request.url);
  const app = state.tabs.find(isApp);
  const tab = state.tabs.find(t => !t.pr && shows(t) === port) ?? (app && !app.url ? app : undefined);
  if (tab) return { ...edit(state, tab.id, { request }), active: tab.id };
  // Only a pull request was open so far: this page is the project's app.
  if (!app && state.app === undefined && !state.tabs.some(t => t.pinned)) return ask(withApp(state), request);
  // The app's own server gets the app's own tab back, not a second one beside it.
  const tabs = added(state.tabs, port === state.app ? { url: request.url, request } : { pinned: request.url, request });
  return { ...state, tabs, active: tabs[tabs.length - 1].id, closed: state.closed.filter(p => p !== port) };
}

/** Show a pull request: its own tab again, or a new one. With nothing open yet
 *  it is the only tab, since nobody asked for the app. */
export function askPullRequest(state: PreviewTabs | undefined, pr: PullRequestRef): PreviewTabs {
  if (!state) return { tabs: [{ id: 0, pr }], active: 0, closed: [] };
  const tabs = state.tabs.some(t => t.pr && samePullRequest(t.pr, pr)) ? state.tabs : added(state.tabs, { pr });
  return { ...state, tabs, active: tabs.find(t => t.pr && samePullRequest(t.pr, pr))!.id };
}

export const withTitle = (state: PreviewTabs, id: number, title: string): PreviewTabs =>
  state.tabs.find(t => t.id === id)?.title === title ? state : edit(state, id, { title });

/** The project's servers right now. A new one gets a tab; one that went away
 *  before anyone opened its tab loses it. */
export function withServers(state: PreviewTabs, servers: string[]): PreviewTabs {
  const running = servers.map(portOf);
  let tabs = state.tabs.filter(t => !t.pinned || t.url || t.request || t.id === state.active || running.includes(portOf(t.pinned)));
  for (const url of servers) {
    const port = portOf(url)!;
    if (!state.closed.includes(port) && !tabs.some(t => shows(t) === port)) tabs = added(tabs, { pinned: url });
  }
  return tabs.length === state.tabs.length && tabs.every((t, i) => t === state.tabs[i]) ? state : { ...state, tabs };
}

export function withPage(state: PreviewTabs, id: number, url: string, title: string): PreviewTabs {
  const tab = state.tabs.find(t => t.id === id);
  return !tab || (tab.url === url && tab.title === title) ? state : edit(state, id, { url, title });
}

export const withIcon = (state: PreviewTabs, id: number, icon: string | undefined): PreviewTabs =>
  state.tabs.find(t => t.id === id)?.icon === icon ? state : edit(state, id, { icon });

/** Close a tab for good: its server does not bring it back, only an agent can.
 *  The last one stays: closing it closes the preview. */
export function closeTab(state: PreviewTabs, id: number): PreviewTabs {
  const at = state.tabs.findIndex(t => t.id === id);
  if (at < 0 || state.tabs.length < 2) return state;
  const port = shows(state.tabs[at]);
  return {
    app: isApp(state.tabs[at]) ? port : state.app,
    tabs: state.tabs.filter(t => t.id !== id),
    active: state.active === id ? (state.tabs[at - 1] ?? state.tabs[1]).id : state.active,
    closed: port ? [...state.closed, port] : state.closed,
  };
}

/** Opened by hand, the preview has the app's own tab, closed earlier or not,
 *  and never opens on a pull request. */
export function withApp(state: PreviewTabs): PreviewTabs {
  const app = state.tabs.find(isApp);
  if (app) return state.tabs.find(t => t.id === state.active)?.pr ? { ...state, active: app.id } : state;
  const id = Math.max(...state.tabs.map(t => t.id)) + 1;
  return { ...state, tabs: [{ id }, ...state.tabs], active: id };
}

/** The page's own title, or its server until it has one. */
export function tabLabel(tab: PreviewTab): string {
  const port = shows(tab);
  return tab.title?.trim() || (tab.pr ? `#${tab.pr.number}` : port ? `localhost:${port}` : "Preview");
}
export const tabAddress = (tab: PreviewTab) => tab.pr ? pullRequestUrl(tab.pr) : tab.url ?? tab.pinned;
export const showsApp = (state: PreviewTabs) => state.tabs.some(t => !t.pr);
export const showsPullRequest = (state: PreviewTabs) => state.tabs.find(t => t.id === state.active)?.pr;
