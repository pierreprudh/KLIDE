// The app preview — your running app in a pane beside the conversation — and
// Design mode, the same page with a picker on it. In Design you select an
// element and change it directly, or pin a comment on it; the review bar
// collects both and sends them as one Work turn to that conversation.
//
// The page is the project's own dev server, framed through the loopback proxy
// in design_canvas.rs, which injects the picker (design_agent.js). Everything
// about the page arrives as messages from that picker — rects, picked
// elements, the page's own tokens — so this works for any local web app, not
// only Klide. Live edits are inline styles in the framed page: nothing touches
// a file until the agent applies the review through the normal diff cards.
//
// Nothing starts by itself. An agent can open the pane, and only a click on Run
// starts the project's server.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { openExternal } from "../../externalLink";
import { SelectMenu } from "../SelectMenu";
import { ContextMenu } from "../ContextMenu";
import { DesignIcon, MoreIcon, PaneExpandIcon, ReplayIcon, SelectToolIcon, CommentToolIcon, UseToolIcon, CloseIcon, SendIcon, CheckIcon, UndoIcon, ChevronIcon } from "../../icons";
import { Z } from "../../zLayers";
import { closeDesignCanvas, designCanvasAlive, designCanvasCandidates, devServerStatus, openDesignCanvas, runDevServer, stopDevServer, type DesignCanvas } from "../../ipc/design";
import { listWorkspaceDir, readWorkspaceTextFile } from "../../workspaceFs";
import { errMessage } from "../../errors";
import { SETTINGS, useSetting } from "../../settingsStore";
import { portOf, type PreviewRequest } from "./previewTabs";
import { alignPreview, glidePreview } from "./previewGlide";
import { InspectionSharing } from "./InspectionSharing";
import { designDockWidth, designTask, devCommand, projectPreviewUrl, sortTokens, type Rect, type ReviewItem, type Facts, type PageTokens } from "./designReview";

type Tool = "select" | "comment" | "use";
type Size = { id: string; label: string; w: number | null; h: number | null };
const SIZES: Size[] = [
  { id: "fit", label: "Fit", w: null, h: null },
  { id: "wide", label: "Desktop", w: 1440, h: 900 },
  { id: "compact", label: "Tablet", w: 900, h: 700 },
  { id: "phone", label: "Phone", w: 390, h: 844 },
];
const EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const GLIDE = 420;
const INSPECTOR = 294;
const BAR = 44;
/** The narrowest pane that still shows a page, and what the chat keeps. */
const MIN_PANE = 400, MIN_CHAT = 360;
const urlKey = (root: string) => `klide.design.url:${root}`;
const readUrl = (root: string) => { try { return localStorage.getItem(urlKey(root)) ?? ""; } catch { return ""; } };
const saveUrl = (root: string, url: string) => { try { localStorage.setItem(urlKey(root), url); } catch { /* best effort */ } };
/** `localhost:5173/settings`: an address the way people read it. */
const short = (url: string) => url.replace(/^http:\/\//, "").replace(/^([^/]+)\/$/, "$1");

/** Why there is no page, in the pane's own words. `log` is the server's. */
type Problem = { title: string; detail?: string; log?: string };

type Props = {
  workspaceRoot: string;
  /** Hidden but kept mounted, so an unsent review survives closing. */
  open: boolean;
  onClose: () => void;
  /** Send the review into the conversation this pane belongs to. */
  onSend: (task: string) => void;
  /** Who answers in that conversation: "Kit", "Claude Code"… */
  agent?: string;
  /** Distance from the window's right edge — the conversation decides, so the
   *  dock opens beside it rather than over it. */
  right?: number;
  availableWidth?: number;
  preview?: boolean;
  sessionKey?: string;
  /** The conversation whose agent may ask to see this page: every tab's own. */
  conversation?: string;
  /** Asked to show `url`, or the project's server, by the user or an agent. */
  requestPreview?: PreviewRequest;
  /** The one server this pane is for. Without it, the project's app. */
  pinned?: string;
  /** Hidden under the tab on screen, with its page still alive. */
  behind?: boolean;
  /** The tabs above the card, one for each server. */
  tabs?: ReactNode;
  expanded?: boolean;
  /** Another conversation's app gives this one its place, or takes it. */
  swap?: boolean;
  onExpanded?: (expanded: boolean) => void;
  /** The page moved, or got a title. */
  onPage?: (url: string, title: string) => void;
  onIcon?: (icon: string | undefined) => void;
  /** Every server of this project that serves a page. */
  onServers?: (urls: string[]) => void;
  onPreview?: (preview: boolean) => void;
  onWidth?: (width: number) => void;
};

export function DesignMode({ workspaceRoot, sessionKey = workspaceRoot, conversation, open, onClose, onSend, agent = "Kit", right = 8, availableWidth, preview = false, requestPreview, pinned, behind, swap, tabs, expanded: wantsExpanded = false, onExpanded, onPreview, onWidth, onPage, onIcon, onServers }: Props) {
  const [address, setAddress] = useState(() => short(readUrl(sessionKey)));
  const [loadedUrl, setLoadedUrl] = useState("");
  const upstream = useRef("");
  const [canvas, setCanvas] = useState<DesignCanvas | null>(null);
  const [unverified, setUnverified] = useState<string[]>([]);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [connecting, setConnecting] = useState(false);
  // It answers, but not with a page: asking again by itself would only blink.
  const [stuck, setStuck] = useState(false);
  // The project's own dev command, and the server Design mode started with it.
  const [runCommand, setRunCommand] = useState<string | null>(null);
  const [server, setServer] = useState<"idle" | "starting" | "running">("idle");
  const [serverLog, setServerLog] = useState("");
  const [tool, setTool] = useState<Tool>(preview ? "use" : "select");
  useEffect(() => { setTool(preview ? "use" : "select"); }, [preview]);
  const [size, setSize] = useState<Size>(SIZES[0]);
  const [hover, setHover] = useState<Rect | null>(null);
  const [picked, setPicked] = useState<Facts | null>(null);
  const [draft, setDraft] = useState<Facts | null>(null);
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [rects, setRects] = useState<Record<number, Rect | null>>({});
  const [epoch, setEpoch] = useState(0); // one per page load; element ids are per load
  const [tokens, setTokens] = useState<PageTokens>({});
  const [shown, setShown] = useState(false);
  const [instant, setInstant] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [stageBox, setStageBox] = useState({ w: 0, h: 0 });
  const [windowWidth, setWindowWidth] = useState(window.innerWidth);
  const [savedWidth, saveWidth] = useSetting(SETTINGS.previewWidth);
  const [dragged, setDragged] = useState<number>();
  const [resizing, setResizing] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; fromKeyboard: boolean } | null>(null);
  // Leaving, the pane keeps the size it had: the conversation takes its room
  // back at the same time, and would shrink it on the way out.
  const shape = useRef({ availableWidth, expanded: wantsExpanded });
  if (open || behind) shape.current = { availableWidth, expanded: wantsExpanded };
  const { availableWidth: beside, expanded } = shape.current;
  const space = beside || windowWidth;
  const fitWidth = (width: number) => Math.min(windowWidth - right - 8, Math.max(MIN_PANE, Math.min(space - MIN_CHAT, width)));
  const dockWidth = fitWidth(dragged ?? (savedWidth || designDockWidth(space)));
  useEffect(() => {
    let settle = 0;
    const resize = () => {
      setWindowWidth(window.innerWidth); setResizing(true);
      clearTimeout(settle); settle = window.setTimeout(() => setResizing(false), 160);
    };
    window.addEventListener("resize", resize);
    return () => { clearTimeout(settle); window.removeEventListener("resize", resize); };
  }, []);
  // The page follows a dragged edge directly; it glides for everything else.
  const glide = dragged !== undefined || resizing ? 0 : GLIDE;
  useLayoutEffect(() => { onWidth?.(dockWidth); }, [dockWidth, onWidth]);
  useLayoutEffect(alignPreview, [open]);
  const frame = useRef<HTMLIFrameElement>(null);
  const addressField = useRef<HTMLInputElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const scrollTimer = useRef(0);
  const nextId = useRef(1);
  const inspecting = picked !== null;

  const post = useCallback((msg: Record<string, unknown>) => {
    if (canvas) frame.current?.contentWindow?.postMessage({ klideDesign: canvas.token, ...msg }, canvas.origin);
  }, [canvas]);

  const active = useRef<DesignCanvas | null>(null);
  const request = useRef(0);
  const [loadId, setLoadId] = useState(0);
  const [approving, setApproving] = useState(false);
  const release = useCallback(() => {
    request.current++;
    if (active.current) void closeDesignCanvas(active.current.token).catch(() => {});
    active.current = null;
  }, []);
  useEffect(() => release, [release]);

  const disconnect = useCallback(() => {
    release();
    setCanvas(null); setShown(false); setConnecting(false);
    setPicked(null); setDraft(null); setHover(null);
  }, [release]);

  const connect = useCallback(async (url: string, retry = false) => {
    const target = url.trim();
    if (!target) return;
    const id = ++request.current;
    const normalized = target.includes("://") ? target : `http://${target}`;
    setConnecting(true); setProblem(null); setStuck(false);
    const previous = active.current?.token;
    for (let attempt = 0; id === request.current; attempt++) {
      try {
        const next = await openDesignCanvas(normalized, previous);
        if (id !== request.current) {
          if (next.token !== previous) void closeDesignCanvas(next.token).catch(() => {});
          return;
        }
        if (previous && next.token !== previous) void closeDesignCanvas(previous).catch(() => {});
        active.current = next;
        upstream.current = normalized;
        setLoadedUrl(normalized); setShown(false); setConnecting(false);
        setLoadId(n => n + 1);
        setCanvas(next); saveUrl(sessionKey, normalized); setAddress(short(normalized));
        return;
      } catch (e) {
        if (id !== request.current) return;
        // Some CLIs print a URL before the socket is ready.
        if (retry && attempt < 12) { await new Promise(resolve => setTimeout(resolve, 500)); continue; }
        if (normalized === upstream.current) disconnect();
        setConnecting(false); setProblem({ title: `Could not open ${short(normalized)}`, detail: `${errMessage(e)}.` });
        return;
      }
    }
  }, [sessionKey, disconnect]);

  /** Which of the project's servers this pane opens by itself, if any. */
  const choose = useCallback((found: string[]) => {
    const mine = pinned ? found.filter(url => portOf(url) === portOf(pinned)) : found;
    return projectPreviewUrl(mine, readUrl(sessionKey));
  }, [pinned, sessionKey]);

  const launching = useRef(false);
  const runApp = useCallback(async (command: string) => {
    if (launching.current) return;
    launching.current = true;
    setApproving(true); setProblem(null); setServerLog("");
    try {
      if (await runDevServer(workspaceRoot, command)) setServer("starting");
    } catch (e) { setProblem({ title: `Could not start ${command}`, detail: errMessage(e) }); }
    finally { launching.current = false; setApproving(false); }
  }, [workspaceRoot]);

  const handled = useRef<typeof requestPreview>(undefined);
  useEffect(() => {
    if (!open) return;
    const incoming = requestPreview && handled.current !== requestPreview ? requestPreview : undefined;
    if (active.current) {
      if (incoming) {
        handled.current = incoming;
        if (incoming.url && incoming.url !== loadedUrl) void connect(incoming.url, true);
      }
      return;
    }
    let cancelled = false;
    const id = request.current;
    void (async () => {
      const [found, command, status] = await Promise.all([
        designCanvasCandidates(workspaceRoot).catch(() => null),
        Promise.all([readWorkspaceTextFile(workspaceRoot, "package.json"), listWorkspaceDir(workspaceRoot, workspaceRoot)])
          .then(([pkg, entries]) => devCommand(pkg, entries.map(e => e.name)))
          .catch(() => null),
        devServerStatus(workspaceRoot).catch(() => null),
      ]);
      if (cancelled || id !== request.current) return;
      setUnverified(found?.other ?? []); setRunCommand(pinned ? null : command);
      handled.current = requestPreview;
      if (incoming?.url) {
        if (status?.running && !pinned) setServer("running");
        void connect(incoming.url, true);
      } else if (status?.running && !pinned) {
        setServer("starting");
      } else {
        const target = choose(found?.project ?? []);
        if (target) void connect(target, true);
      }
    })();
    return () => { cancelled = true; };
  }, [open, connect, choose, pinned, workspaceRoot, requestPreview]);

  // The user or an agent may start the server later, and a stopped one comes
  // back: keep looking while the pane shows. Only this project's own servers
  // open by themselves, never a remembered port alone.
  useEffect(() => {
    if (!open || canvas || connecting || approving || server !== "idle" || stuck) return;
    let cancelled = false;
    let timer: number;
    let attempts = 0;
    async function discover() {
      if (!document.hidden) {
        const id = request.current;
        const [found, status] = await Promise.all([
          designCanvasCandidates(workspaceRoot).catch(() => null),
          devServerStatus(workspaceRoot).catch(() => null),
        ]);
        if (cancelled || id !== request.current || launching.current) return;
        if (status?.running && !pinned) { setServer("starting"); return; }
        if (found) setUnverified(found.other);
        const target = choose(found?.project ?? []);
        if (target) { void connect(target, true); return; }
      }
      timer = window.setTimeout(discover, ++attempts < 20 ? 3000 : 10_000);
    }
    timer = window.setTimeout(discover, 2500);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [open, canvas, connecting, approving, server, stuck, pinned, workspaceRoot, choose, connect]);

  // The project may run more than its app: tell the tabs what else there is.
  const report = useRef(onServers);
  report.current = onServers;
  useEffect(() => {
    if (!open || !shown) return;
    let cancelled = false;
    const scan = async () => {
      if (document.hidden) return;
      const found = await designCanvasCandidates(workspaceRoot).catch(() => null);
      if (!cancelled && found) report.current?.(found.project);
    };
    void scan();
    const timer = window.setInterval(scan, 10_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [open, shown, workspaceRoot]);

  useEffect(() => {
    if (!open || !canvas || !shown || connecting) return;
    let cancelled = false;
    let misses = 0;
    let timer: number;
    async function check(token: string) {
      const alive = await designCanvasAlive(token).catch(() => null);
      if (cancelled || active.current?.token !== token) return;
      misses = alive === false ? misses + 1 : 0;
      if (misses >= 2) {
        disconnect(); setServer("idle");
        setProblem({ title: "Your app stopped responding", detail: "It comes back here as soon as its server is up." });
        return;
      }
      timer = window.setTimeout(() => check(token), misses ? 800 : 4000);
    }
    timer = window.setTimeout(() => check(canvas.token), 4000);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [open, canvas, shown, connecting, disconnect]);

  // A managed process belongs to its folder, not the current React mount.
  useEffect(() => {
    if (!open || server === "idle") return;
    let cancelled = false;
    let timer: number;
    const started = Date.now();
    let nextScan = started + 3000;
    const poll = async () => {
      try {
        const status = await devServerStatus(workspaceRoot);
        if (cancelled) return;
        if (!status.running) {
          setServer("idle"); disconnect();
          // No command: Stop was pressed, here or from another conversation.
          setProblem(status.command ? { title: `${status.command} stopped`, log: status.tail.trim().split("\n").slice(-8).join("\n") } : null);
          return;
        }
        if (server === "starting") {
          setServerLog(status.tail.trim().split("\n").pop() ?? "");
          let target = status.url;
          // Quiet scripts may listen without printing a URL.
          if (!target && Date.now() >= nextScan) {
            nextScan = Date.now() + 3000;
            const found = await designCanvasCandidates(workspaceRoot).catch(() => null);
            if (cancelled) return;
            if (found) target = choose(found.project);
          }
          if (target) {
            setServer("running");
            if (!active.current) void connect(projectPreviewUrl([target], readUrl(sessionKey)) ?? target, true);
            return;
          }
          if (Date.now() - started > 90_000) {
            setServer("running"); setProblem({ title: "Your app is running", detail: "It did not say on which address. Type it above." });
            return;
          }
        }
      } catch (e) { if (!cancelled) setProblem({ title: "Klide lost track of the server", detail: errMessage(e) }); }
      if (!cancelled) timer = window.setTimeout(poll, server === "starting" ? 600 : 2500);
    };
    void poll();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [open, server, workspaceRoot, sessionKey, choose, connect, disconnect]);

  const stopApp = async () => {
    try {
      await stopDevServer(workspaceRoot);
      setServer("idle"); disconnect(); setProblem(null);
    } catch (e) { setProblem({ title: "Could not stop the server", detail: errMessage(e) }); }
  };

  // A refused connection, a non-HTML response or a blocked picker never sends ready.
  useEffect(() => {
    if (!open || !canvas || shown) return;
    const timeout = window.setTimeout(() => {
      disconnect(); setStuck(true);
      setProblem({ title: "The page did not load", detail: "Something answered at this address, but not with a page Klide can show." });
    }, 20_000);
    return () => window.clearTimeout(timeout);
  }, [open, canvas, shown, disconnect, loadId]);

  /** The page is at `url`, on the proxy: show and remember where that is on the
   *  dev server. An address being typed is left alone. */
  function follow(url: unknown, title: unknown) {
    try {
      const page = new URL(String(url)), original = new URL(upstream.current);
      if (page.origin !== canvas?.origin) return;
      original.pathname = page.pathname; original.search = page.search; original.hash = page.hash;
      setLoadedUrl(original.href); saveUrl(sessionKey, original.href);
      onPage?.(original.href, typeof title === "string" ? title : "");
      if (document.activeElement !== addressField.current) setAddress(short(original.href));
    } catch { /* No usable address in the message: keep the one shown. */ }
  }

  // Messages from the picker inside the page.
  useEffect(() => {
    if (!canvas) return;
    const onMessage = (e: MessageEvent) => {
      const m = e.data;
      if (e.origin !== canvas.origin || e.source !== frame.current?.contentWindow || !m || m.klideDesign !== canvas.token) return;
      switch (m.type) {
        case "route": follow(m.url, m.title); break;
        case "ready": {
          follow(m.url, m.title);
          setEpoch(n => n + 1); setPicked(null); setDraft(null); setHover(null); setRects({});
          setTokens(m.tokens ?? {}); setShown(true);
          break;
        }
        case "tokens": setTokens(m.tokens ?? {}); break;
        case "icon": onIcon?.(typeof m.icon === "string" && m.icon.startsWith("data:image/") ? m.icon : undefined); break;
        case "hover": setHover(m.rect); break;
        case "scrolling":
          setInstant(true); clearTimeout(scrollTimer.current);
          scrollTimer.current = window.setTimeout(() => setInstant(false), 140);
          break;
        case "rects": setHover(null); setRects(Object.fromEntries((m.rects as { id: number; rect: Rect | null }[]).map(r => [r.id, r.rect]))); break;
        case "pick":
          if (m.tool === "comment") { setDraft(m.element); setPicked(null); }
          else { setPicked(m.element); setDraft(null); }
          break;
        case "facts": setPicked(p => (p && p.id === m.element.id ? m.element : p)); break;
        case "hide": if (open) onClose(); break;
        case "key":
          if (!open || preview) break;
          if (m.key === "Escape") escape();
          else setTool(({ v: "select", c: "comment", u: "use" } as const)[m.key as "v" | "c" | "u"]);
          break;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  });

  useEffect(() => { post({ type: "tool", tool }); if (tool !== "select") setPicked(null); if (tool === "use") { setDraft(null); setHover(null); } }, [tool, post, epoch]);
  const watched = useMemo(() => [...new Set([picked?.id, draft?.id, ...items.filter(i => i.kind === "comment" && !i.resolved && i.epoch === epoch).map(i => i.elementId)].filter((x): x is number => typeof x === "number"))], [picked, draft, items, epoch]);
  useEffect(() => { post({ type: "watch", ids: watched }); }, [watched, post]);

  // One step back per Esc: the selection, then a comment being written, then the
  // expanded view. The preview itself stays: a stray Esc must not take the app away.
  function escape() {
    if (picked) setPicked(null);
    else if (draft) setDraft(null);
    else if (expanded) onExpanded?.(false);
    else if (!preview) onClose();
  }
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => {
      if (e.defaultPrevented || (e.target as HTMLElement)?.closest?.("input, textarea, select")) return;
      if (e.key === "Escape" && (!preview || expanded) && !(e.target as HTMLElement)?.closest?.("[role=dialog]")) { e.preventDefault(); escape(); }
      if (preview || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "v") setTool("select");
      if (e.key === "c") setTool("comment");
      if (e.key === "u") setTool("use");
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  });

  useLayoutEffect(() => {
    const measure = () => { const r = stage.current?.getBoundingClientRect(); if (r) setStageBox({ w: r.width, h: r.height }); };
    measure(); const ro = new ResizeObserver(measure); if (stage.current) ro.observe(stage.current); return () => ro.disconnect();
  }, [open]);
  const flush = preview && !size.w;
  const availW = Math.max(200, stageBox.w - (flush ? 0 : 32) - (inspecting ? INSPECTOR : 0));
  const availH = Math.max(200, stageBox.h - BAR - (flush ? 0 : preview ? 32 : 124));
  const pageH = size.h ?? availH;
  const scale = size.w ? Math.min(1, availW / size.w, availH / pageH) : 1;
  // A page without a size of its own follows the pane by CSS alone, so it never
  // trails an edge that moves.
  const fill = `calc(100% - ${flush ? 0 : 32}px)`;
  const pageSize = size.w ? { width: size.w * scale, height: pageH * scale } : { width: fill, height: fill };

  function apply(prop: string, value: string, label: string) {
    const p = picked; if (!p) return;
    const prior = items.find((i): i is Extract<ReviewItem, { kind: "edit" }> => i.kind === "edit" && i.epoch === epoch && i.elementId === p.id && i.prop === prop);
    const from = prior?.from ?? (prop === "text" ? p.text ?? "" : (p.style as Record<string, string>)[camel(prop)] ?? "");
    post({ type: "set", id: p.id, prop, value });
    setItems(is => [...is.filter(i => i !== prior), { kind: "edit", id: nextId.current++, epoch, elementId: p.id, component: p.component, where: p.where, prop, label, from, to: value }]);
  }
  function undo(i: ReviewItem) {
    if (i.kind === "edit" && i.epoch === epoch) post({ type: "unset", id: i.elementId, prop: i.prop, from: i.from });
    setItems(is => is.filter(x => x.id !== i.id));
  }
  function addComment(text: string) {
    if (!draft || !text.trim()) return;
    const n = items.filter(i => i.kind === "comment").length + 1;
    setItems(is => [...is, { kind: "comment", id: nextId.current++, epoch, elementId: draft.id, component: draft.component, where: draft.where, n, text: text.trim(), resolved: false }]);
    setDraft(null);
  }
  function send(extra: string) {
    onSend(designTask(items, extra, canvas ? short(loadedUrl) : null));
    for (const i of items) if (i.kind === "edit" && i.epoch === epoch) post({ type: "unset", id: i.elementId, prop: i.prop, from: i.from });
    setItems([]); setReviewOpen(false); setPicked(null); onClose();
  }

  const sorted = useMemo(() => sortTokens(tokens), [tokens]);
  const box = (id: number | undefined) => (id === undefined ? null : rects[id] ?? null);
  const pickedBox = box(picked?.id) ?? picked?.rect ?? null;
  const draftBox = box(draft?.id) ?? draft?.rect ?? null;
  const sameBox = hover && pickedBox && hover.x === pickedBox.x && hover.y === pickedBox.y && hover.w === pickedBox.w;

  const busy = connecting || approving || server === "starting" || (canvas !== null && !shown);
  const stopLabel = `Stop ${runCommand ?? "the dev server"}`;
  return createPortal(
    <aside className="klide-preview-pane" aria-label={preview ? "App preview" : "Design mode"} inert={!open} aria-hidden={!open}
      data-open={open || behind || undefined} data-behind={behind || undefined} data-swap={swap || undefined} data-under-tabs={beside || expanded ? "" : undefined}
      style={{ right, width: expanded ? beside || windowWidth - right - 8 : dockWidth, zIndex: behind ? Z.dock - 1 : Z.dock }}>
      <div className="klide-preview-tabrow" style={{ width: dockWidth }}>{tabs}</div>
      <div ref={stage} className="klide-preview-card">
        <div hidden={expanded} className="klide-preview-grip" role="separator" tabIndex={0} aria-label="Resize preview" aria-orientation="vertical"
          aria-valuenow={dockWidth} aria-valuemin={MIN_PANE} aria-valuemax={fitWidth(Infinity)} title="Drag to resize, double-click to reset"
          onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); setDragged(dockWidth); }}
          onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setDragged(window.innerWidth - right - e.clientX); }}
          onLostPointerCapture={() => { if (dragged !== undefined) saveWidth(dockWidth); setDragged(undefined); }}
          onDoubleClick={() => { glidePreview("width"); saveWidth(0); }}
          onKeyDown={e => {
            const step = { ArrowLeft: 24, ArrowRight: -24 }[e.key];
            if (step) { e.preventDefault(); glidePreview("width"); saveWidth(fitWidth(dockWidth + step)); }
          }} />
        <div className="klide-preview-bar">
          <form className="klide-preview-address" onSubmit={e => { e.preventDefault(); addressField.current?.blur(); void connect(address); }}>
            <input ref={addressField} value={address} onFocus={e => e.currentTarget.select()} onChange={e => setAddress(e.target.value)}
              onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); setAddress(short(loadedUrl)); e.currentTarget.blur(); } }}
              spellCheck={false} autoComplete="off" aria-label="Address" placeholder="localhost:5173" />
            {canvas && <Soft label="Reload page" onClick={() => void connect(loadedUrl)}><ReplayIcon size={14} /></Soft>}
          </form>
          <Reveal on={!preview}><div className="klide-preview-tools" role="group" aria-label="Design tools">
            <Soft label="Select (V)" on={tool === "select"} onClick={() => setTool("select")}><SelectToolIcon size={16} /></Soft>
            <Soft label="Comment (C)" on={tool === "comment"} onClick={() => setTool("comment")}><CommentToolIcon size={16} /></Soft>
            <Soft label="Use the page (U)" on={tool === "use"} onClick={() => setTool("use")}><UseToolIcon size={16} /></Soft>
          </div></Reveal>
          {open && conversation && <InspectionSharing conversation={conversation} agent={agent} canvas={canvas} frame={frame} epoch={epoch}
            ready={shown && !!canvas && !connecting} problem={problem && !canvas && !connecting && !approving && server !== "starting" ? problem.title : undefined}
            selection={picked?.id ?? draft?.id} interactive={tool === "use"}
            resize={to => {
              const id = to === "desktop" ? "wide" : to === "tablet" ? "compact" : to;
              setSize(SIZES.find(s => s.id === id) ?? SIZES[0]);
              return new Promise(resolve => window.setTimeout(resolve, GLIDE + 80));
            }} />}
          <Reveal on={!!canvas}><SelectMenu label="Viewport" value={size.id}
            options={SIZES.map(s => ({ value: s.id, label: s.label, hint: s.w ? `${s.w} × ${s.h}` : "Panel width" }))}
            onChange={id => setSize(SIZES.find(s => s.id === id) ?? SIZES[0])} /></Reveal>
          <Reveal on={!!onPreview && (!!canvas || !preview)}><Soft label={preview ? "Design mode: change it by pointing" : "Leave Design mode"} on={!preview} onClick={() => onPreview?.(!preview)}><DesignIcon size={16} /></Soft></Reveal>
          <Reveal on={!!canvas || server !== "idle"}><Soft label="More" onClick={e => {
            const at = e.currentTarget.getBoundingClientRect();
            setMenu({ x: at.right, y: at.bottom + 6, fromKeyboard: e.detail === 0 });
          }}><MoreIcon size={17} /></Soft></Reveal>
          <Soft label={expanded ? "Back beside the conversation" : "Expand"} onClick={() => onExpanded?.(!expanded)}><PaneExpandIcon expanded={expanded} size={16} /></Soft>
          <i className="klide-preview-progress" data-on={busy || undefined} aria-hidden />
        </div>
        {menu && <ContextMenu {...menu} align="end" onClose={() => setMenu(null)} items={[
          ...(canvas ? [
            { type: "item" as const, label: "Open in Browser", onSelect: () => void openExternal(loadedUrl) },
            { type: "item" as const, label: "Copy Address", onSelect: () => void navigator.clipboard.writeText(loadedUrl) },
          ] : []),
          ...(canvas && server !== "idle" ? [{ type: "separator" as const }] : []),
          ...(server !== "idle" ? [{ type: "item" as const, label: stopLabel, onSelect: () => void stopApp() }] : []),
        ]} />}

        {canvas && problem && <div role="alert" className="klide-preview-notice" style={{ top: BAR + 10 }}>
          <div><b>{problem.title}</b>{problem.detail && <span>{problem.detail}</span>}</div>
          <Soft label="Dismiss" onClick={() => setProblem(null)}><CloseIcon size={13} /></Soft>
        </div>}
        {/* canvas */}
        <div className="klide-preview-stage" data-framed={!flush || undefined}
          style={{ top: BAR, paddingBottom: preview ? 0 : 92, paddingRight: inspecting ? INSPECTOR : 0, transition: `padding ${glide}ms ${EASE}, background-color ${GLIDE}ms ${EASE}` }}>
          {canvas && !shown && <div role="status" className="visual-sr-only">Loading {short(loadedUrl)}</div>}
          {canvas ? (
            <div style={{ ...pageSize, transition: `width ${glide}ms ${EASE}, height ${glide}ms ${EASE}` }}>
              <div style={{ position: "relative", width: `${100 / scale}%`, height: `${100 / scale}%`, transform: `scale(${scale})`, transformOrigin: "0 0", transition: `transform ${glide}ms ${EASE}, width ${glide}ms ${EASE}, height ${glide}ms ${EASE}, border-radius ${glide}ms ${EASE}, box-shadow ${glide}ms ${EASE}`,
                boxShadow: flush ? "none" : "0 0 0 .5px var(--panel-border), var(--shadow-raised)", borderRadius: flush ? 0 : "var(--radius-xl)", overflow: "hidden", background: shown ? "var(--bg-panel)" : "transparent" }}>
                <iframe key={loadId} ref={frame} src={canvas.url} title="Your running app" style={{ width: "100%", height: "100%", border: 0, display: "block", opacity: shown ? 1 : 0, transition: `opacity 200ms ${EASE}`, pointerEvents: dragged === undefined ? undefined : "none" }} />
                <Ring r={tool !== "use" && hover && !sameBox ? hover : null} dashed instant={instant} />
                <Ring r={pickedBox ?? draftBox} instant={instant} />
                {!preview && items.map(i => {
                  if (i.kind !== "comment" || i.resolved || i.epoch !== epoch) return null;
                  const r = rects[i.elementId];
                  return r ? <Pin key={i.id} n={i.n} r={r} scale={scale} onClick={() => setReviewOpen(true)} /> : null;
                })}
              </div>
            </div>
          ) : (
            <NoPage opening={connecting ? short(address) : null} approving={approving} starting={server === "starting"} problem={problem} log={serverLog}
              asker={requestPreview?.fromAgent ? agent : null} pinned={pinned} command={runCommand} others={pinned ? [] : unverified}
              onOpen={url => void connect(url)} onRun={() => runCommand && void runApp(runCommand)} onStop={() => void stopApp()}
              onRetry={address ? () => void connect(address) : undefined} />
          )}
        </div>

        {!preview && draft && draftBox && frame.current && (
          <Anchored frame={frame.current} r={draftBox} scale={scale}>
            <CommentBox target={draft} onCancel={() => setDraft(null)} onSave={addComment} />
          </Anchored>
        )}

        {/* inspector island */}
        <div className="menu-glass" style={{ position: "absolute", top: BAR + 12, right: 12, bottom: 12, width: INSPECTOR - 16, borderRadius: "var(--radius-xl)", overflow: "hidden auto", zIndex: 2,
          opacity: picked ? 1 : 0, transform: picked ? "none" : "translateX(16px)", pointerEvents: picked ? "auto" : "none", transition: `opacity 260ms ${EASE}, transform ${GLIDE}ms ${EASE}` }}>
          <Held value={picked}>{p => <Inspector picked={p} tokens={sorted} apply={apply} close={() => setPicked(null)} />}</Held>
        </div>

        <div className="klide-preview-review" data-on={!preview || undefined} inert={preview}><ReviewBar items={items} epoch={epoch} open={reviewOpen} setOpen={setReviewOpen} undo={undo}
          resolve={c => setItems(is => is.map(i => (i.id === c.id && i.kind === "comment" ? { ...i, resolved: !i.resolved } : i)))}
          send={send} agent={agent} inspector={inspecting}
          hint={!canvas ? "Open your app to start" : tool === "use" ? "Using the page. V selects, C comments" : tool === "comment" ? "Click anything to leave a comment" : "Click anything to change it"} /></div>
      </div>
    </aside>,
    document.body,
  );
}

const camel = (p: string) => p.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

// ── surfaces ────────────────────────────────────────────────────────────────
function Inspector({ picked, tokens, apply, close }: { picked: Facts; tokens: ReturnType<typeof sortTokens>; apply: (prop: string, value: string, label: string) => void; close: () => void }) {
  const s = picked.style;
  const px = (v: string) => Math.round(parseFloat(v) || 0);
  return (
    <div style={{ fontSize: "var(--fs-base)" }}>
      <div style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "14px 14px 12px" }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ color: "var(--fg-strong)", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{picked.component || picked.where}</div>
          {picked.component && <div style={{ color: "var(--fg-dim)", fontSize: "var(--fs-xs)", marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{picked.where}</div>}
        </div>
        <Soft label="Deselect (Esc)" onClick={close}><CloseIcon size={14} /></Soft>
      </div>
      {picked.text !== null && (
        <Group title="Text">
          <textarea key={`${picked.id}`} defaultValue={picked.text} rows={2} onBlur={e => e.target.value !== picked.text && apply("text", e.target.value, "Text")} style={{ ...field, width: "100%", resize: "vertical" }} />
        </Group>
      )}
      <Group title="Spacing">
        <Pair>
          <Num label="Vertical" value={px(s.paddingTop)} onChange={v => { apply("padding-top", `${v}px`, "Padding top"); apply("padding-bottom", `${v}px`, "Padding bottom"); }} />
          <Num label="Horizontal" value={px(s.paddingRight)} onChange={v => { apply("padding-left", `${v}px`, "Padding left"); apply("padding-right", `${v}px`, "Padding right"); }} />
          <Num label="Gap" value={px(s.gap)} onChange={v => apply("gap", `${v}px`, "Gap")} />
          <Num label="Radius" value={px(s.borderRadius)} onChange={v => apply("border-radius", `${v}px`, "Radius")} />
        </Pair>
        {tokens.radii.length > 0 && <Steps tokens={tokens.radii} current={s.borderRadius} onPick={t => apply("border-radius", `var(${t})`, "Radius")} />}
      </Group>
      <Group title="Type">
        {tokens.sizes.length > 0
          ? <Steps tokens={tokens.sizes} current={s.fontSize} onPick={t => apply("font-size", `var(${t})`, "Font size")} />
          : <Pair><Num label="Size" value={px(s.fontSize)} onChange={v => apply("font-size", `${v}px`, "Font size")} /></Pair>}
        <div style={{ display: "flex", gap: 2, marginTop: 6 }}>
          {[["400", "Regular"], ["700", "Bold"]].map(([w, l]) => <Soft key={w} wide on={(Number(s.fontWeight) >= 600 ? "700" : "400") === w} onClick={() => apply("font-weight", w, "Weight")}>{l}</Soft>)}
        </div>
      </Group>
      {(tokens.text.length > 0 || tokens.surface.length > 0) && (
        <Group title="Colour">
          {tokens.text.length > 0 && <Swatches tokens={tokens.text} current={s.color} onPick={t => apply("color", `var(${t.name})`, "Text colour")} />}
          {tokens.text.length > 0 && tokens.surface.length > 0 && <div style={{ height: 8 }} />}
          {tokens.surface.length > 0 && <Swatches tokens={tokens.surface} current={s.backgroundColor} onPick={t => apply("background-color", `var(${t.name})`, "Background")} />}
        </Group>
      )}
    </div>
  );
}

function ReviewBar({ items, epoch, open, setOpen, undo, resolve, send, agent, hint, inspector }: {
  items: ReviewItem[]; epoch: number; open: boolean; setOpen: (o: boolean) => void; undo: (i: ReviewItem) => void;
  resolve: (c: ReviewItem) => void; send: (extra: string) => void; agent: string; hint: string; inspector: boolean;
}) {
  const [extra, setExtra] = useState("");
  const edits = items.filter(i => i.kind === "edit").length;
  const comments = items.filter(i => i.kind === "comment" && !i.resolved).length;
  const summary = [edits && `${edits} edit${edits > 1 ? "s" : ""}`, comments && `${comments} comment${comments > 1 ? "s" : ""}`].filter(Boolean).join(", ");
  const canSend = edits + comments > 0 || extra.trim().length > 0;
  const go = () => { if (!canSend) return; send(extra); setExtra(""); };
  return (
    <div style={{ position: "absolute", left: 0, right: inspector ? INSPECTOR : 0, bottom: 16, display: "flex", justifyContent: "center", pointerEvents: "none", zIndex: 3, transition: `right ${GLIDE}ms ${EASE}` }}>
      <div className="menu-glass" style={{ width: "min(640px, calc(100% - 32px))", borderRadius: "var(--radius-xl)", overflow: "hidden", pointerEvents: "auto" }}>
        <div style={{ maxHeight: open && items.length ? 260 : 0, opacity: open && items.length ? 1 : 0, overflowY: "auto", transition: `max-height ${GLIDE}ms ${EASE}, opacity 260ms ${EASE}` }}>
          <div style={{ padding: "8px 8px 0" }}>
            {items.map(i => {
              const done = i.kind === "comment" && i.resolved;
              const stale = i.epoch !== epoch;
              return (
                <div key={i.id} className="klide-design-row" style={{ display: "flex", alignItems: "center", gap: 10, padding: "7px 8px", borderRadius: "var(--radius-md)", opacity: done ? 0.5 : 1 }}>
                  <span style={{ width: 18, textAlign: "center", color: i.kind === "comment" ? "var(--accent-strong)" : "var(--fg-dim)", fontSize: "var(--fs-xs)", fontWeight: 700 }}>{i.kind === "comment" ? i.n : "–"}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textDecoration: done ? "line-through" : undefined }}>
                      {i.kind === "edit" ? `${i.label} ${i.from || "—"} → ${i.to}` : i.text}
                    </div>
                    <div style={{ color: "var(--fg-dim)", fontSize: "var(--fs-xs)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {[i.component, i.where].filter(Boolean).join(", ")}{stale ? " (from before the page reloaded)" : ""}
                    </div>
                  </div>
                  {i.kind === "comment" && <Soft label={i.resolved ? "Reopen" : "Resolve"} onClick={() => resolve(i)}><CheckIcon size={14} /></Soft>}
                  <Soft label={i.kind === "edit" ? "Undo" : "Delete"} onClick={() => undo(i)}>{i.kind === "edit" ? <UndoIcon size={14} /> : <CloseIcon size={14} />}</Soft>
                </div>
              );
            })}
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "flex-end", gap: 8, padding: 10, borderTop: `var(--line-w) solid ${open && items.length ? "var(--panel-border)" : "transparent"}`, transition: `border-color 260ms ${EASE}` }}>
          <textarea value={extra} onChange={e => setExtra(e.target.value)} rows={1} placeholder={summary ? `Anything else for ${agent}?` : hint} aria-label={`Message for ${agent}`}
            onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); go(); } }}
            style={{ flex: 1, resize: "none", border: 0, outline: "none", boxShadow: "none", background: "transparent", color: "var(--fg)", font: "inherit", fontSize: "var(--fs-md)", padding: "6px 4px", lineHeight: 1.4 }} />
          {items.length > 0 && (
            <button onClick={() => setOpen(!open)} className="klide-design-soft" style={{ ...plain, display: "inline-flex", alignItems: "center", gap: 4, padding: "6px 8px", borderRadius: "var(--radius-lg)", color: "var(--fg-muted)", fontSize: "var(--fs-base)" }}>
              {summary || "Review"} <ChevronIcon open={open} size={12} />
            </button>
          )}
          <button disabled={!canSend} onClick={go} aria-label={`Send to ${agent}`} title={`Send to ${agent}`}
            style={{ ...plain, width: 32, height: 32, borderRadius: 999, display: "grid", placeItems: "center", background: "var(--control-primary-bg)", color: "var(--control-primary-fg)", opacity: canSend ? 1 : 0.35, cursor: "default", transition: `opacity 200ms ${EASE}` }}>
            <SendIcon size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}

/** The pane without a page: one sentence on why, one thing to do about it. */
function NoPage({ opening, approving, starting, problem, log, asker, pinned, command, others, onOpen, onRun, onStop, onRetry }: {
  /** The address being opened, if one is. */
  opening: string | null; approving: boolean; starting: boolean; problem: Problem | null; log: string;
  /** Set when an agent opened the pane: it says who wants to show the app. */
  asker: string | null; command: string | null;
  /** The one server this pane waits for, when it is not the app's. */
  pinned?: string;
  /** Servers Klide cannot tie to this project. */
  others: string[];
  onOpen: (url: string) => void; onRun: () => void; onStop: () => void; onRetry?: () => void;
}) {
  const [showOthers, setShowOthers] = useState(false);
  if (opening) return <div key="opening" className="klide-preview-empty" data-late>Opening {opening}</div>;
  if (approving) return <div key="approving" className="klide-preview-empty" data-late><b>Confirm in the macOS dialog</b><p>It asks once for this project.</p></div>;
  if (starting) return (
    <div key="starting" className="klide-preview-empty">
      <b>Starting your app</b>
      <code>{log || command}</code>
      <button type="button" className="klide-button klide-button-secondary" onClick={onStop}>Stop</button>
    </div>
  );
  const [title, detail] = problem ? [problem.title, problem.detail]
    : pinned ? [`Nothing answers at ${short(pinned)}`, "It opens here as soon as its server is up."]
    : asker ? [`${asker} wants to show you the app`, command ? "It needs the project's server, and only you can start it from here." : "Start the project's server and it opens here."]
    : ["Your app is not running", command ? "Start it here. If you or an agent start it elsewhere, it opens by itself." : "Start its server and it opens here by itself, or type an address above."];
  return (
    <div key="idle" className="klide-preview-empty" role={problem ? "alert" : undefined}>
      <b>{title}</b>
      {detail && <p>{detail}</p>}
      {problem?.log && <pre>{problem.log}</pre>}
      {command && <button type="button" className="klide-button klide-button-primary" onClick={onRun}>{problem?.log ? "Run again" : "Run"} <code>{command}</code></button>}
      {problem && !problem.log && onRetry && <button type="button" className="klide-button klide-button-secondary" onClick={onRetry}>Try again</button>}
      {others.length > 0 && <div className="klide-preview-others">
        <button type="button" aria-expanded={showOthers} onClick={() => setShowOthers(!showOthers)}>Other servers on this Mac <ChevronIcon open={showOthers} size={11} /></button>
        {showOthers && <><p>They may belong to another project.</p><div className="klide-preview-servers">{others.map(url => <Soft key={url} wide onClick={() => onOpen(url)}>{short(url)}</Soft>)}</div></>}
      </div>}
    </div>
  );
}

function CommentBox({ target, onCancel, onSave }: { target: Facts; onCancel: () => void; onSave: (t: string) => void }) {
  const [text, setText] = useState("");
  return (
    <div className="menu-glass" style={{ width: 280, borderRadius: "var(--radius-xl)", padding: 10 }}>
      <div style={{ color: "var(--fg-dim)", fontSize: "var(--fs-xs)", marginBottom: 6, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{[target.component, target.where].filter(Boolean).join(", ")}</div>
      <textarea autoFocus value={text} onChange={e => setText(e.target.value)} rows={3} placeholder="What should change here?" aria-label="Comment"
        onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSave(text); } if (e.key === "Escape") { e.stopPropagation(); onCancel(); } }}
        style={{ ...field, width: "100%", resize: "none", border: 0, boxShadow: "none", padding: 2, fontSize: "var(--fs-md)" }} />
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 4 }}>
        <Soft wide onClick={onCancel}>Cancel</Soft>
        <button disabled={!text.trim()} onClick={() => onSave(text)} style={{ ...plain, padding: "5px 12px", borderRadius: "var(--radius-lg)", background: "var(--control-primary-bg)", color: "var(--control-primary-fg)", opacity: text.trim() ? 1 : 0.4 }}>Comment</button>
      </div>
    </div>
  );
}

// ── parts ────────────────────────────────────────────────────────────────────
const plain: CSSProperties = { border: 0, background: "transparent", cursor: "default", font: "inherit" };
const field: CSSProperties = { boxSizing: "border-box", minWidth: 0, background: "transparent", color: "var(--fg)", border: "var(--hairline-panel)", borderRadius: "var(--radius-lg)", padding: "5px 8px", font: "inherit", fontSize: "var(--fs-base)", outline: "none" };

/** Keeps rendering the last value while a surface fades out. */
function Held<T>({ value, children }: { value: T | null; children: (v: T) => ReactNode }) {
  const last = useRef<T | null>(null);
  if (value !== null) last.current = value;
  return last.current === null ? null : <>{children(last.current)}</>;
}
/** A part of the bar that makes its own room, and gives it back. */
function Reveal({ on, children }: { on: boolean; children: ReactNode }) {
  return <div className="klide-preview-reveal" data-on={on || undefined} inert={!on}><div>{children}</div></div>;
}
function Soft({ label, on, wide, onClick, children }: { label?: string; on?: boolean; wide?: boolean; onClick: (e: MouseEvent<HTMLButtonElement>) => void; children: ReactNode }) {
  return <button type="button" title={label} aria-label={label} aria-pressed={on} onClick={onClick} className={on ? "klide-design-soft on" : "klide-design-soft"}
    style={{ ...plain, background: undefined, height: 28, minWidth: 28, padding: wide ? "0 10px" : 0, display: "inline-grid", placeItems: "center", borderRadius: "var(--radius-lg)", color: on ? "var(--fg-strong)" : "var(--fg-muted)", fontSize: "var(--fs-base)", whiteSpace: "nowrap" }}>{children}</button>;
}
function Group({ title, children }: { title: string; children: ReactNode }) {
  return <section style={{ padding: "10px 14px 14px", borderTop: "var(--hairline-soft)" }}><div style={{ color: "var(--fg-dim)", fontSize: "var(--fs-xs)", marginBottom: 8 }}>{title}</div>{children}</section>;
}
const Pair = ({ children }: { children: ReactNode }) => <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1fr)", gap: 8 }}>{children}</div>;
function Num({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) {
  return <label style={{ display: "flex", alignItems: "center", gap: 6, ...field, padding: "4px 8px" }}>
    <span style={{ color: "var(--fg-dim)", fontSize: "var(--fs-xs)", flex: 1 }}>{label}</span>
    <input key={value} type="number" min={0} defaultValue={value} onChange={e => e.target.value !== "" && onChange(Number(e.target.value))}
      style={{ width: 40, border: 0, outline: "none", boxShadow: "none", background: "transparent", color: "var(--fg)", font: "inherit", textAlign: "right" }} />
  </label>;
}
function Steps({ tokens, current, onPick }: { tokens: { name: string; value: string; short: string }[]; current: string; onPick: (t: string) => void }) {
  return <div style={{ display: "flex", gap: 2, marginTop: 8, padding: 2, borderRadius: "var(--radius-lg)", border: "var(--hairline-panel)" }}>
    {tokens.map(t => <button key={t.name} title={`${t.name}: ${t.value}`} onClick={() => onPick(t.name)} className={t.value === current ? "klide-design-soft on" : "klide-design-soft"}
      style={{ ...plain, flex: 1, minWidth: 0, height: 24, borderRadius: "var(--radius-md)", color: "var(--fg-muted)", fontSize: "var(--fs-xs)", overflow: "hidden", textOverflow: "ellipsis" }}>{t.short}</button>)}
  </div>;
}
function Swatches({ tokens, current, onPick }: { tokens: { name: string; value: string; rgb: string }[]; current: string; onPick: (t: { name: string }) => void }) {
  return <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
    {tokens.map(t => <button key={t.name} title={t.name} aria-label={t.name} onClick={() => onPick(t)}
      style={{ width: 24, height: 24, borderRadius: 999, background: t.value, border: "var(--hairline-panel)", boxShadow: t.rgb === current ? "0 0 0 2px var(--bg-elevated), 0 0 0 3.5px var(--accent)" : "none", cursor: "default", padding: 0, transition: `box-shadow 160ms ${EASE}` }} />)}
  </div>;
}
/** One ring that glides from element to element and fades when it has none. */
function Ring({ r, dashed, instant }: { r: Rect | null; dashed?: boolean; instant?: boolean }) {
  const last = useRef<Rect | null>(null);
  if (r) last.current = r;
  const b = r ?? last.current;
  if (!b) return null;
  const ms = dashed ? 160 : 260;
  const move = instant ? "" : `transform ${ms}ms ${EASE}, width ${ms}ms ${EASE}, height ${ms}ms ${EASE}, `;
  return <div style={{ position: "absolute", left: 0, top: 0, transform: `translate(${b.x - 2}px, ${b.y - 2}px)`, width: b.w + 4, height: b.h + 4, pointerEvents: "none", borderRadius: 6,
    border: `1.5px ${dashed ? "dashed" : "solid"} var(--accent)`, background: dashed ? "color-mix(in srgb, var(--accent) 5%, transparent)" : "transparent",
    opacity: r ? 1 : 0, transition: `${move}opacity 180ms ${EASE}`, willChange: "transform" }} />;
}
function Pin({ n, r, scale, onClick }: { n: number; r: Rect; scale: number; onClick: () => void }) {
  const s = 22 / scale;
  return <button onClick={onClick} aria-label={`Comment ${n}`} style={{ ...plain, position: "absolute", left: r.x + r.w - s / 2, top: r.y - s / 2, width: s, height: s, borderRadius: "999px 999px 999px 2px",
    background: "var(--accent)", color: "var(--control-primary-fg)", fontSize: 11 / scale, fontWeight: 700, display: "grid", placeItems: "center", boxShadow: `0 0 0 ${2 / scale}px var(--bg)`, animation: `klide-design-pop 320ms ${EASE}` }}>{n}</button>;
}
function Anchored({ frame, r, scale, children }: { frame: HTMLIFrameElement; r: Rect; scale: number; children: ReactNode }) {
  const f = frame.getBoundingClientRect();
  const left = Math.min(window.innerWidth - 300, f.left + (r.x + r.w) * scale + 12);
  const top = Math.max(70, Math.min(window.innerHeight - 220, f.top + r.y * scale));
  return <div style={{ position: "fixed", left, top, zIndex: 5, animation: `klide-design-in 220ms ${EASE}` }}>{children}</div>;
}
