import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { Conversation } from "../ai/types";
import {
  CONVERSATIONS_CHANGED_EVENT,
  loadConversations,
} from "../ai/storedConversations";
import { DotGridLoader, KlideMark } from "../ai/icons";
import { generalFolder, linkedProjectForPath, normalizeProjectPath } from "../../projectPaths";
import { useNeedsYouIds } from "../../runAttention";
import {
  conversationStatusWord,
  conversationTitle,
  conversationViewMark,
  useConversationStatusOf,
  type ConversationStatus,
} from "../../conversationView";
import { openPr, runOutcomesLabel, useOutcomesOf } from "../../ipc/runOutcomes";
import { conversationStartedAt } from "../ai/storedConversations";
import { morph } from "../../morph";
import { SETTINGS, useSetting } from "../../settingsStore";
import { setConversationDrag } from "../../conversationDrag";
import { usePreviewBeside } from "../design/PreviewHost";
import { SWITCH_MS, useCloseButton, useShapeSlide } from "./tabMotion";
import { CheckIcon, CloseIcon, ErrorIcon, FolderIcon, FolderOpenIcon, NeedsYouIcon, NewTaskIcon } from "../../icons";

/**
 * The Workspace strip — Focus's Workspace style puts every open project
 * across the top of the window, each as a grey folder holding its
 * conversations.
 *
 * - A project shows open while it is on screen (it is the Workspace, or the
 *   split half's conversation belongs to it) and folded otherwise; clicking
 *   its name pins your choice until the strip remounts.
 * - Folded, it is just the folder and its name — plus the bubble when one of its
 *   conversations needs you, so a question elsewhere is never hidden.
 * - The conversation on screen is not a pill: the canvas card grows up into
 *   the strip to meet it (`.klide-ws-current`), and picking another one slides
 *   that tab across. Every change here goes through `morph`.
 *
 * - A group holds the conversations you opened, like browser tabs, in the
 *   order you opened (or dragged) them — never the project's whole history.
 *   One that needs you shows too, so a question is never hidden.
 *
 * The strip owns no conversation state. It reads the stored index, the
 * attention and running stores, and hands clicks to the host, which opens
 * them through the same `openFocusConversation` the rail uses.
 */
export type WorkspaceStripProps = {
  /** Open projects, in strip order. */
  projects: readonly string[];
  /** The app's Workspace — the project the main half belongs to. */
  activeRoot: string | null;
  /** The conversation in the main half, when a chat is up. It joins the card. */
  primaryId: string | null;
  /** True while the canvas shows the new-task home: the active project's
   *  "+" becomes its tab and the card grows up to meet it. */
  homeOpen?: boolean;
  /** The conversation in the split half, if any. It shows raised. */
  splitId: string | null;
  /** Open a conversation; `split` when ⌘ was held. */
  onOpenConversation: (convo: Conversation, split: boolean) => void;
  /** Close the split pane when its conversation tab is closed. */
  onCloseSplit: () => void;
  /** "+" at the end of a group: the new-task screen, in that project. */
  onNewTask: (root: string) => void;
  /** The trailing "+": open another project. */
  onOpenProject: () => void;
  /** Remove a project from the strip (history and recents untouched). */
  onCloseProject: (root: string) => void;
};

function basename(path: string): string {
  if (generalFolder(path)) return "General";
  return path.split("/").filter(Boolean).pop() ?? path;
}

/** A `view-transition-name` must be an identifier, and unique on the page. */
function transitionName(prefix: string, raw: string): string {
  return `${prefix}-${raw.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

function vt(name: string): CSSProperties {
  return { viewTransitionName: name } as CSSProperties;
}

function useStoredConversations(): Conversation[] {
  const [convos, setConvos] = useState<Conversation[]>(() => loadConversations<Conversation>());
  useEffect(() => {
    const reload = () => setConvos(loadConversations<Conversation>());
    window.addEventListener(CONVERSATIONS_CHANGED_EVENT, reload);
    window.addEventListener("storage", reload);
    return () => {
      window.removeEventListener(CONVERSATIONS_CHANGED_EVENT, reload);
      window.removeEventListener("storage", reload);
    };
  }, []);
  return convos;
}

/** The widest a conversation may be, and the narrowest (its logo). */
const RUN_MAX = 180;
const RUN_MIN = 34;
/** The narrowest a title is worth showing: below this it is a letter or two. */
const RUN_SNAP = 76;
/** What the open conversation gets on top of the cap (see `.klide-ws-current`). */
const CURRENT_EXTRA = 40;
/** What it always gets: beside a preview the strip is narrow, and the names of
 *  other projects scroll before the open conversation loses its own. */
const CURRENT_MIN = 132;
/** The foot of the open tab and the round of the card, side by side. */
const CORNER = 18;

/** What the strip holds, measured once: everything that keeps its width, and
 *  each conversation's natural width, first in line for a title first. */
export type StripContent = { fixed: number; runs: readonly { width: number; current?: boolean }[] };
/** `cap`: the widest a conversation showing its title may be. `titled`: how many
 *  show it besides the open one; the rest are logos. */
export type StripFit = { cap: number; titled: number };

/** Titles for as many conversations as there is room for, sharing it evenly. */
export function fitRuns({ fixed, runs }: StripContent, room: number): StripFit {
  const others = runs.filter((r) => !r.current);
  const open = runs.filter((r) => r.current);
  const total = (cap: number, titled: number) =>
    fixed +
    open.reduce((sum, r) => sum + Math.min(r.width, RUN_MAX, Math.max(CURRENT_MIN, cap + CURRENT_EXTRA)), 0) +
    others.reduce((sum, r, i) => sum + (i < titled ? Math.max(RUN_MIN, Math.min(r.width, cap)) : RUN_MIN), 0);
  let titled = others.length;
  while (titled > 0 && total(RUN_SNAP, titled) > room) titled--;
  if (total(RUN_MAX, titled) <= room) return { cap: RUN_MAX, titled };
  let lo = RUN_MIN, hi = RUN_MAX;
  while (hi - lo > 0.05) {
    const mid = (lo + hi) / 2;
    if (total(mid, titled) <= room) lo = mid;
    else hi = mid;
  }
  return { cap: Math.floor(lo * 10) / 10, titled };
}

/** Every title shows and none is squeezed: the strip has room to spare. */
export function hasRoomToSpare({ runs }: StripContent, { cap, titled }: StripFit): boolean {
  return cap >= RUN_MAX && titled >= runs.filter((r) => !r.current).length;
}

type Measured = StripContent & { els: readonly HTMLElement[] };

function readContent(strip: HTMLElement): Measured {
  const box = strip.getBoundingClientRect();
  const last = strip.lastElementChild?.getBoundingClientRect();
  const pad = parseFloat(getComputedStyle(strip).paddingRight) || 0;
  const inOpenProject = (el: Element) => (el.closest(".klide-ws-group")?.querySelector(".klide-ws-current") ? 0 : 1);
  // The open project's conversations are first in line for a title.
  const els = [...strip.querySelectorAll<HTMLElement>(".klide-ws-drawer[data-open] .klide-ws-tab > .klide-ws-run")]
    .map((el) => ({ el, rank: inOpenProject(el) }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ el }) => el);
  const runs = els.map((el) => ({
    width: el.getBoundingClientRect().width,
    current: el.classList.contains("klide-ws-current"),
  }));
  const all = last ? last.right - box.left + strip.scrollLeft + pad : 0;
  return { fixed: all - runs.reduce((sum, r) => sum + r.width, 0), runs, els };
}

/**
 * Fit the strip to the window: titles share one cap (`--ws-run-max`), and when
 * there is no room for all of them, the last in line are logos (`data-logo`).
 * Project names never shrink; at worst the strip scrolls.
 *
 * `layoutKey` names everything that changes the strip's natural width — the
 * groups, their folds, the tabs shown and their titles. The content is read
 * when that changes or the sidebar folds, at the widths things are moving to,
 * so the tabs make one move alongside whatever set them off.
 */
function useFitStrip(ref: React.RefObject<HTMLElement | null>, layoutKey: string) {
  const [railCollapsed] = useSetting(SETTINGS.railCollapsed);
  const content = useRef<Measured | null>(null);
  const shown = useRef<StripFit>({ cap: RUN_MAX, titled: 0 });
  /** Until when a change of widths is easing, and must not be cut short. */
  const easing = useRef(0);
  const gliding = useRef(0);
  /** How long the strip takes to settle: with the tab's shape on a switch, with
   *  the drawers and the sidebar on anything that moves those. */
  const pace = useRef(FOLD_MS);
  const openTab = layoutKey.split("\n", 1)[0];
  const folds = layoutKey.split("\n").slice(1).map((group) => group.split("|", 2).join("|")).join("\n");
  const last = useRef({ openTab, folds, railCollapsed });
  /** Where the strip was last scrolled by hand, and where `reveal` last put it. */
  const byHand = useRef(0);
  const placed = useRef(0);

  const apply = (el: HTMLElement, next: StripFit) => {
    shown.current = next;
    el.style.setProperty("--ws-run-max", `${next.cap}px`);
    let i = 0;
    for (const run of content.current?.els ?? []) {
      run.toggleAttribute("data-logo", !run.classList.contains("klide-ws-current") && i++ >= next.titled);
    }
  };

  const fit = () => {
    const el = ref.current;
    if (!el) return;
    const before = shown.current;
    // Natural widths, with the width transition off so none is caught midway.
    el.dataset.fitting = "";
    const next = atMotionEnd(el, () => {
      el.dataset.measuring = "";
      el.style.setProperty("--ws-run-max", `${RUN_MAX}px`);
      const room = el.clientWidth;
      const fitted = () => {
        content.current = readContent(el);
        return fitRuns(content.current, room);
      };
      // Pull request numbers only take room the strip has to spare: shown
      // while every tab keeps its title and none is squeezed.
      el.dataset.prs = "";
      let next = fitted();
      if (content.current && !hasRoomToSpare(content.current, next)) {
        delete el.dataset.prs;
        next = fitted();
      }
      el.style.setProperty("--ws-run-max", `${before.cap}px`);
      delete el.dataset.measuring;
      return next;
    });
    void el.offsetWidth;
    delete el.dataset.fitting;
    if (next.cap !== before.cap || next.titled !== before.titled) easing.current = performance.now() + pace.current;
    apply(el, next);
  };

  /** The window's edge, or the sidebar's, is being dragged: keep up with it
   *  directly. Only a title giving way to its logo, or coming back, eases. */
  const follow = () => {
    const el = ref.current;
    if (!el || !content.current || performance.now() < easing.current) return;
    const before = shown.current;
    const next = fitRuns(content.current, el.clientWidth);
    // The pull request numbers go before any title gives way. They come back
    // once the edge rests, with the next `fit`.
    if (el.dataset.prs !== undefined && !hasRoomToSpare(content.current, next)) return fit();
    if (next.cap === before.cap && next.titled === before.titled) return;
    if (next.titled !== before.titled) {
      easing.current = performance.now() + pace.current;
      apply(el, next);
      return;
    }
    el.dataset.fitting = "";
    apply(el, next);
    void el.offsetWidth;
    delete el.dataset.fitting;
  };

  /** Where the strip meets its ends. More to the right than there is room for: it
   *  fades out there. The open tab at a corner of the card: that corner is square,
   *  or the tab's foot would hang over the round of it. */
  const edge = () => {
    const el = ref.current;
    if (!el) return;
    const box = el.getBoundingClientRect(), tab = el.querySelector(".klide-ws-current")?.getBoundingClientRect();
    const over = (x: number) => !!tab && tab.left - CORNER < x && tab.right + CORNER > x;
    el.parentElement?.toggleAttribute("data-square-left", over(box.left));
    el.parentElement?.toggleAttribute("data-square-right", over(box.right));
    el.toggleAttribute("data-more", el.scrollWidth - el.clientWidth - el.scrollLeft > 1 && !over(box.right));
  };

  /** Bring the open tab whole into the strip, with the "+" beside it, no further
   *  from `from` than that takes. The widths ease meanwhile, so the place to
   *  stop is read again each frame. */
  const reveal = (from: number) => {
    const start = performance.now(), begin = ref.current?.scrollLeft ?? 0, over = pace.current;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const step = () => {
      const el = ref.current;
      const tab = el?.querySelector(".klide-ws-current")?.getBoundingClientRect();
      const t = Math.min(1, (performance.now() - start) / over);
      if (el && tab) {
        const at = el.scrollLeft - el.getBoundingClientRect().left;
        const least = tab.right + at + 2 * CORNER - el.clientWidth, most = tab.left + at - CORNER;
        const to = Math.max(0, Math.min(Math.max(from, least), most));
        el.scrollLeft = still ? to : begin + (to - begin) * (1 - (1 - t) ** 4);
        placed.current = el.scrollLeft;
      }
      gliding.current = t < 1 ? requestAnimationFrame(step) : 0;
    };
    cancelAnimationFrame(gliding.current);
    gliding.current = requestAnimationFrame(step);
  };

  useLayoutEffect(() => {
    const was = last.current;
    last.current = { openTab, folds, railCollapsed };
    const switched = was.openTab !== openTab && was.folds === folds && was.railCollapsed === railCollapsed;
    const settleOver = (ms: number) => {
      pace.current = ms;
      ref.current?.style.setProperty("--ws-refit", `${ms}ms`);
    };
    settleOver(switched ? SWITCH_MS : FOLD_MS);
    fit();
    edge();
    const after = window.setTimeout(() => settleOver(FOLD_MS), SWITCH_MS + 50);
    return () => window.clearTimeout(after);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutKey, railCollapsed]);
  useEffect(() => {
    reveal(ref.current?.scrollLeft ?? 0);
    return () => { cancelAnimationFrame(gliding.current); gliding.current = 0; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openTab]);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let settle = 0;
    const scrolled = () => {
      edge();
      // Neither `reveal` nor the browser, which pulls the strip back as it widens.
      if (!gliding.current && !settle && Math.abs(el.scrollLeft - placed.current) > 1) byHand.current = placed.current = el.scrollLeft;
    };
    el.addEventListener("scroll", scrolled, { passive: true });
    el.addEventListener("transitionend", edge);
    let given: Animation | undefined;
    const ro = new ResizeObserver(() => {
      window.clearTimeout(settle);
      settle = window.setTimeout(() => { settle = 0; fit(); edge(); reveal(byHand.current); }, 120);
      edge();
      // A sidebar fold was fitted when it began. The preview takes its room, or
      // gives it back, without a word to the strip: that is fitted here.
      const giving = el.getAnimations?.().find((a) => a instanceof CSSTransition && a.transitionProperty === "margin-right");
      if (giving && giving !== given) fit();
      else if (!giving && motionOf(el).length === 0) follow();
      given = giving;
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", scrolled);
      el.removeEventListener("transitionend", edge);
      window.clearTimeout(settle);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/** `--rail-fold` (tokens.css), which the tabs' widths share. */
const FOLD_MS = 420;

/** The transitions that decide the strip's layout: the sidebar's width, the
 *  canvas's gutter, the strip's own margin and its projects' drawers. */
function motionOf(strip: HTMLElement): Animation[] {
  return [
    document.querySelector(".klide-focus-rail"),
    strip.parentElement,
    strip,
    ...strip.querySelectorAll(".klide-ws-drawer"),
  ].flatMap((el) => el?.getAnimations?.().filter((a) => a instanceof CSSTransition) ?? []);
}

/** Run `read` with whatever is moving laid out as it will end. Nothing is
 *  painted in between: the transitions go back to where they were. */
function atMotionEnd<T>(strip: HTMLElement, read: () => T): T {
  const moving = motionOf(strip).map((a) => ({ a, at: a.currentTime }));
  // Just short of the end, so none of them counts as finished.
  for (const { a } of moving) a.currentTime = Number(a.effect?.getComputedTiming().endTime ?? 0) - 0.01;
  try {
    return read();
  } finally {
    for (const { a, at } of moving) a.currentTime = at;
  }
}

/** Which projects' drawers are on their way open or shut. Set before the first
 *  frame, whatever moved them: a click on the folder, or a conversation opening
 *  in another project. */
function useSliding(folds: readonly { root: string; folded: boolean }[]) {
  const [sliding, setSliding] = useState<Record<string, boolean>>({});
  const last = useRef<Map<string, boolean> | null>(null);
  const key = folds.map((f) => `${f.root}|${f.folded}`).join("\n");
  useLayoutEffect(() => {
    const prev = last.current;
    last.current = new Map(folds.map((f) => [f.root, f.folded]));
    if (!prev || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const moved = folds.filter((f) => prev.has(f.root) && prev.get(f.root) !== f.folded);
    if (moved.length) setSliding((s) => ({ ...s, ...Object.fromEntries(moved.map((f) => [f.root, true])) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const settled = (root: string) => setSliding((s) => ({ ...s, [root]: false }));
  return [sliding, settled] as const;
}

function Mark({ convo, size = 15 }: { convo: Conversation; size?: number }) {
  return conversationViewMark(convo, "agent", size)?.node ?? <KlideMark size={size} />;
}

/** The conversations you have open in the strip, in tab order. A
 *  conversation joins when it comes on screen (from here, the rail or
 *  anywhere) and leaves when you close its tab. History is untouched. */
const OPEN_KEY = "klide.workspaceStrip.open";

function loadOpen(): readonly string[] {
  try {
    // The hidden/order pair this list replaced.
    localStorage.removeItem("klide.workspaceStrip.hidden");
    localStorage.removeItem("klide.workspaceStrip.order");
    const raw = JSON.parse(localStorage.getItem(OPEN_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function saveOpen(ids: readonly string[]) {
  try {
    localStorage.setItem(OPEN_KEY, JSON.stringify(ids));
  } catch {
    // Storage full or unavailable: the tabs still hold for this session.
  }
}

/** A group's tabs: its open conversations in tab order, then any that needs
 *  you without being open, newest first. */
export function groupConversations(
  list: readonly Conversation[],
  open: readonly string[],
  needsYou: (id: string) => boolean,
): Conversation[] {
  const byId = new Map(list.map((c) => [c.id, c]));
  const opened = open.map((id) => byId.get(id)).filter((c): c is Conversation => !!c);
  const openSet = new Set(open);
  const asking = list
    .filter((c) => !openSet.has(c.id) && needsYou(c.id))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return [...opened, ...asking];
}

/** The open list with `ids` (one group's tabs, in their new order) moved to
 *  its end — the other groups' relative order is untouched. Only the tab that
 *  was `dragged` may join: a "needs you" or closing tab the drag merely passed
 *  stays out, or it would outlive its reason to show. */
export function reorderOpen(open: readonly string[], ids: readonly string[], dragged?: string): string[] {
  const kept = ids.filter((id) => open.includes(id) || id === dragged);
  const moved = new Set(kept);
  return [...open.filter((id) => !moved.has(id)), ...kept];
}

/** `ids` with `moved` taken out and put back in front of slot `index`
 *  (a slot counted in the list as it was, before the move). */
export function moveTo(ids: readonly string[], moved: string, index: number): string[] {
  const from = ids.indexOf(moved);
  const rest = ids.filter((id) => id !== moved);
  const to = from >= 0 && from < index ? index - 1 : index;
  rest.splice(Math.max(0, Math.min(rest.length, to)), 0, moved);
  return rest;
}

/** Where the view lands when the open conversation's tab is closed: the tab
 *  to its right, else the one to its left, else nothing (the new-task screen). */
export function closeLanding<T extends { id: string }>(visible: readonly T[], id: string): T | null {
  const at = visible.findIndex((c) => c.id === id);
  if (at < 0) return null;
  return visible[at + 1] ?? visible[at - 1] ?? null;
}

/** Arrow keys move along the strip like a toolbar (Tab still visits each). */
export function moveKey(key: string): "prev" | "next" | "first" | "last" | null {
  if (key === "ArrowLeft") return "prev";
  if (key === "ArrowRight") return "next";
  if (key === "Home") return "first";
  if (key === "End") return "last";
  return null;
}

/** Where a move lands among `count` buttons, from `at` (-1 = none focused).
 *  Wraps at either end, like a toolbar. */
export function stepIndex(at: number, count: number, move: "prev" | "next" | "first" | "last"): number {
  if (count === 0) return -1;
  if (move === "first") return 0;
  if (move === "last") return count - 1;
  if (at < 0) return move === "next" ? 0 : count - 1;
  return (at + (move === "next" ? 1 : -1) + count) % count;
}

/** The strip's reachable buttons, in order — not those in a folded drawer,
 *  nor a tab's ×: arrows walk the tabs, and Delete closes the focused one. */
function stripButtons(strip: HTMLElement): HTMLButtonElement[] {
  return [...strip.querySelectorAll<HTMLButtonElement>("button")].filter(
    (b) => !b.closest("[inert]") && !b.disabled && !b.classList.contains("klide-ws-tab-close"),
  );
}

/** What stands at the head of a tab: the agent's logo, unless the conversation
 *  waits on you, is working, or finished or failed while you were elsewhere. */
function TabMark({ convo, status }: { convo: Conversation; status: ConversationStatus }) {
  switch (status) {
    case "needs-you":
      return <NeedsYouIcon size={15} />;
    case "running":
      return <DotGridLoader size={13} color="var(--accent)" label="Working" />;
    case "finished-unseen":
      return <CheckIcon size={15} />;
    case "failed-unseen":
      return <ErrorIcon size={15} />;
    case "idle":
      return <Mark convo={convo} />;
  }
}

/** What a screen reader hears after a conversation's title and agent. */
export function runStatus(s: { current: boolean; split: boolean; status: ConversationStatus }): string[] {
  const out: string[] = [];
  if (s.current) out.push("open");
  else if (s.split) out.push("open beside");
  const word = conversationStatusWord(s.status);
  if (word) out.push(word);
  return out;
}

export function waitingPhrase(n: number): string {
  return n === 1 ? "1 conversation needs you" : `${n} conversations need you`;
}

export function WorkspaceStrip({
  projects,
  activeRoot,
  primaryId,
  homeOpen = false,
  splitId,
  onOpenConversation,
  onCloseSplit,
  onNewTask,
  onOpenProject,
  onCloseProject,
}: WorkspaceStripProps) {
  const convos = useStoredConversations();
  const needsYou = useNeedsYouIds();
  // needs you > running (its own run or a live background worker) > finished
  // unseen > idle — the one precedence (src/conversationView.ts).
  const statusOf = useConversationStatusOf();
  const stripRef = useRef<HTMLElement>(null);
  const [pinnedFold, setPinnedFold] = useState<Record<string, boolean>>({});
  const [open, setOpen] = useState<readonly string[]>(loadOpen);
  /** The tab being dragged — `dragover` can't read the payload, only we can. */
  const dragging = useRef<{ id: string; root: string } | null>(null);
  /** Where a dragged tab would land: before tab `index` of `root`'s group. */
  const [slot, setSlot] = useState<{ root: string; index: number } | null>(null);

  // A conversation that comes on screen — from here, the rail or anywhere —
  // gets its tab, at the end of its group.
  useEffect(() => {
    const opened = [...new Set([primaryId, splitId])].filter((id): id is string => !!id && !open.includes(id));
    if (opened.length === 0) return;
    const next = [...open, ...opened];
    saveOpen(next);
    setOpen(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [primaryId, splitId]);

  const byProject = useMemo(() => {
    const map = new Map<string, Conversation[]>();
    for (const root of projects) map.set(normalizeProjectPath(root) ?? root, []);
    for (const convo of convos) {
      const owner = linkedProjectForPath(convo.cwd, projects);
      if (owner) map.get(owner)?.push(convo);
    }
    return map;
  }, [convos, projects]);

  const shownIds = new Set([primaryId, splitId].filter(Boolean) as string[]);
  const active = normalizeProjectPath(activeRoot);

  const groups = projects.map((rawRoot) => {
    const root = normalizeProjectPath(rawRoot) ?? rawRoot;
    const list = byProject.get(root) ?? [];
    const onScreen = root === active || list.some((c) => shownIds.has(c.id));
    const folded = pinnedFold[root] ?? !onScreen;
    const waiting = list.filter((c) => needsYou.has(c.id));
    // The open tabs, plus — for the moment its close hands the view to a
    // neighbour — the conversation still on screen.
    const tabs = open.includes(primaryId ?? "") || !primaryId ? open : [...open, primaryId];
    const visible = groupConversations(list, tabs, (id) => needsYou.has(id));
    return { rawRoot, root, list, folded, waiting, visible };
  });
  const tabbed = groups.flatMap((g) => g.visible);
  const outcomes = useOutcomesOf(
    tabbed.map((c) => ({ id: c.id, cwd: c.cwd ?? "", branch: c.branch ?? "", createdMs: conversationStartedAt(c) })),
    tabbed.filter((c) => statusOf(c.id) === "running").map((c) => c.id).join(),
  );
  const homeId = homeOpen && !primaryId && active ? `home:${active}` : null;
  const [sliding, settled] = useSliding(groups);
  const closeButton = useCloseButton();
  const showConversation = usePreviewBeside();
  useFitStrip(
    stripRef,
    // The open tab is wider than the rest, and its project first in line for titles.
    `${homeId ?? ""}|${primaryId ?? ""}\n` + groups
      .map((g) => `${g.root}|${g.folded ? 1 : 0}|${g.waiting.length}|${g.visible.map((c) => `${c.id}:${c.title}:${openPr(outcomes[c.id])?.prNumber ?? ""}`).join(",")}`)
      .join("\n"),
  );
  useShapeSlide(stripRef, primaryId ?? homeId);

  return (
    <nav
      ref={stripRef}
      className="klide-ws-strip"
      aria-label="Open projects"
      data-tauri-drag-region
      onDragLeave={(e) => {
        // Off the strip (towards the canvas, to open beside): no landing line.
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setSlot(null);
      }}
      onKeyDown={(e) => {
        const target = moveKey(e.key);
        if (!target || !stripRef.current) return;
        const buttons = stripButtons(stripRef.current);
        const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next = buttons[stepIndex(at, buttons.length, target)];
        if (!next) return;
        e.preventDefault();
        next.focus();
      }}
    >
      {groups.map(({ rawRoot, root, folded, waiting, visible }) => {
        const name = basename(root);
        const home = homeId !== null && root === active;
        const drawerId = transitionName("ws-drawer", root);
        return (
          <div
            key={root}
            role="group"
            aria-label={name}
            className="klide-ws-group"
            data-folded={folded || undefined}
            style={{ ...vt(transitionName("ws-group", root)), viewTransitionClass: "klide-ws-group" } as CSSProperties}
          >
            <button
              type="button"
              className="klide-ws-folder"
              aria-expanded={!folded}
              aria-controls={drawerId}
              title={folded ? `Show ${name}'s conversations` : `Fold ${name}`}
              onClick={() => {
                // Not a view transition: the drawer below slides open in the
                // live layout, so the neighbours glide with it frame by frame
                // instead of cross-fading two snapshots.
                setPinnedFold((p) => ({ ...p, [root]: !folded }));
              }}
            >
              {folded ? <FolderIcon size={16} /> : <FolderOpenIcon size={16} />}
              <span className="klide-ws-folder-name">{name}</span>
              {folded && waiting.length > 0 && (
                <>
                  <span className="klide-ws-waiting" aria-hidden>
                    <span className="klide-ws-waiting-mark" title={waiting.map((c) => `${conversationTitle(c)} needs you`).join("\n")}>
                      <NeedsYouIcon size={15} />
                    </span>
                    {waiting.length > 1 && waiting.length}
                  </span>
                  <span className="visual-sr-only">, {waitingPhrase(waiting.length)}</span>
                </>
              )}
            </button>

            {/* The drawer: always rendered, its width eased between 0 and its
                content by a grid track, so opening reads as one slide. Folded,
                it is inert — out of the tab order and the accessibility tree. */}
            <div
              id={drawerId}
              className="klide-ws-drawer"
              data-open={!folded || undefined}
              data-sliding={sliding[root] || undefined}
              inert={folded}
              onTransitionEnd={(e) => {
                if (e.target === e.currentTarget && e.propertyName === "grid-template-columns")
                  settled(root);
              }}
            >
              <div className="klide-ws-drawer-inner">
                {visible.map((c, i) => {
                  const current = c.id === primaryId;
                  const split = !current && c.id === splitId;
                  const title = conversationTitle(c);
                  const label = conversationViewMark(c)?.label;
                  const state = statusOf(c.id);
                  const prs = outcomes[c.id];
                  const pr = openPr(prs);
                  const status = runStatus({ current, split, status: state });
                  if (prs?.length) status.push(runOutcomesLabel(prs));
                  const close = () => {
                    // Tabs of deleted conversations drop out here too — not
                    // on load, where the index may not have arrived yet.
                    const known = new Set(convos.map((x) => x.id));
                    const next = open.filter((id) => id !== c.id && (known.size === 0 || known.has(id)));
                    saveOpen(next);
                    setOpen(next);
                    if (split) onCloseSplit();
                    if (!current) return;
                    const landing = closeLanding(visible, c.id);
                    if (landing) onOpenConversation(landing, false);
                    else morph(() => onNewTask(rawRoot));
                  };
                  return (
                    <div
                      key={c.id}
                      className="klide-ws-tab"
                      data-current={current || undefined}
                      data-drop={
                        slot?.root === root && slot.index === i
                          ? "before"
                          : slot?.root === root && slot.index === i + 1 && i === visible.length - 1
                            ? "after"
                            : undefined
                      }
                      style={{ "--i": i } as CSSProperties}
                      onPointerEnter={(e) => closeButton.wait(e.currentTarget)}
                      onPointerLeave={(e) => closeButton.hide(e.currentTarget)}
                      onAuxClick={(e) => {
                        // A middle click closes, as in a browser.
                        if (e.button === 1) {
                          e.preventDefault();
                          close();
                        }
                      }}
                      onDragOver={(e) => {
                        // Only a tab of this same project reorders here; any
                        // other drag passes through untouched.
                        if (dragging.current?.root !== root) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "copy";
                        const box = e.currentTarget.getBoundingClientRect();
                        const index = e.clientX < box.left + box.width / 2 ? i : i + 1;
                        setSlot((s) => (s?.root === root && s.index === index ? s : { root, index }));
                      }}
                      onDrop={(e) => {
                        const drag = dragging.current;
                        const at = slot;
                        setSlot(null);
                        if (!drag || drag.root !== root || at?.root !== root) return;
                        e.preventDefault();
                        e.stopPropagation();
                        const ids = moveTo(visible.map((x) => x.id), drag.id, at.index);
                        if (ids.join() === visible.map((x) => x.id).join()) return;
                        const next = reorderOpen(open, ids, drag.id);
                        saveOpen(next);
                        // The tabs carry view-transition names: they glide to
                        // their new places.
                        morph(() => setOpen(next));
                      }}
                    >
                    <button
                      type="button"
                      aria-current={current ? "page" : undefined}
                      className={current ? "klide-ws-run klide-ws-current" : "klide-ws-run"}
                      data-raised={split || undefined}
                      draggable
                      onDragStart={(e) => {
                        // One drag, two meanings: along the strip it reorders,
                        // onto the canvas it opens beside (App's drop halves).
                        setConversationDrag(e.dataTransfer, c.id);
                        const tab = e.currentTarget.parentElement;
                        if (tab) closeButton.hide(tab);
                        dragging.current = { id: c.id, root };
                      }}
                      onDragEnd={() => {
                        dragging.current = null;
                        setSlot(null);
                      }}
                      title={[title, label, ...status].filter(Boolean).join(", ") + (current ? "" : " — ⌘-click to open beside")}
                      style={vt(current ? "ws-current" : transitionName("ws-run", c.id))}
                      onClick={(e) => {
                        // A tab switch swaps in place, like a browser tab: no
                        // snapshot morph, which would hold input for its whole
                        // run. The tab you are on is already open, at most under an
                        // expanded preview.
                        if (current && !e.metaKey) return showConversation();
                        // Count again from here: a double click must not close
                        // what it opened.
                        const tab = e.currentTarget.parentElement;
                        if (tab?.matches(":hover")) closeButton.wait(tab);
                        onOpenConversation(c, e.metaKey);
                      }}
                      onKeyDown={(e) => {
                        // ⌘↩ is the keyboard's ⌘-click: open beside.
                        if (e.key === "Enter" && e.metaKey) {
                          e.preventDefault();
                          onOpenConversation(c, true);
                        }
                        // Delete or Backspace closes the focused tab, as in the editor strip.
                        if (e.key === "Delete" || e.key === "Backspace") {
                          e.preventDefault();
                          close();
                        }
                      }}
                    >
                      {/* The logo's place says what the conversation is doing, so
                          a tab never changes width and one shrunk to its logo
                          still tells. Same bubble and grid as the rail. */}
                      <span className="klide-ws-run-mark" aria-hidden data-status={state}>
                        <TabMark convo={c} status={state} />
                      </span>
                      <span
                        className="klide-ws-run-title"
                        style={needsYou.has(c.id) ? { color: "var(--warning)" } : undefined}
                      >
                        {title}
                      </span>
                      {pr && <span className="klide-ws-run-pr" aria-hidden>#{pr.prNumber}</span>}
                      {current && <span className="klide-ws-shape" aria-hidden />}
                      {(label || status.length > 0) && (
                        <span className="visual-sr-only">
                          {[label, ...status].filter(Boolean).map((part) => `, ${part}`).join("")}
                        </span>
                      )}
                    </button>
                    {/* Over the logo, Safari-style: the tab never changes width. Shown
                        once the pointer has rested on the tab. */}
                    <button
                      type="button"
                      className="klide-ws-tab-close"
                      aria-label={`Close ${title}`}
                      title="Close tab"
                      onClick={(e) => {
                        e.stopPropagation();
                        close();
                      }}
                    >
                      <CloseIcon size={10} />
                    </button>
                    </div>
                  );
                })}

                {/* On the new-task home the "+" is that page's tab: it opens
                    into "New task" and the card grows up to meet it. */}
                {home ? (
                  <button
                    type="button"
                    className="klide-ws-run klide-ws-current klide-ws-newtab"
                    style={{ "--i": visible.length, ...vt("ws-current") } as CSSProperties}
                    aria-current="page"
                    title={`New task in ${name}`}
                  >
                    <span className="klide-ws-run-mark" aria-hidden>
                      <NewTaskIcon size={14} />
                    </span>
                    <span className="klide-ws-run-title">New task</span>
                    <span className="klide-ws-shape" aria-hidden />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="klide-ws-icon"
                    style={{ "--i": visible.length } as CSSProperties}
                    aria-label={`New task in ${name}`}
                    title={`New task in ${name}`}
                    onClick={() => morph(() => onNewTask(rawRoot))}
                  >
                    <NewTaskIcon size={14} />
                  </button>
                )}
              </div>
            </div>

            <button
              type="button"
              className="klide-ws-close"
              aria-label={`Close ${name}`}
              title={`Close ${name}`}
              onClick={() => morph(() => onCloseProject(rawRoot))}
            >
              <span className="klide-ws-close-badge" aria-hidden>
                <CloseIcon size={9} />
              </span>
            </button>
          </div>
        );
      })}
      <button
        type="button"
        className="klide-ws-icon klide-ws-add"
        aria-label="Open a project"
        title="Open a project"
        onClick={onOpenProject}
      >
        <NewTaskIcon size={15} />
      </button>
    </nav>
  );
}
