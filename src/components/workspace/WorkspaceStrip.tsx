import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import type { Conversation } from "../ai/types";
import {
  CONVERSATIONS_CHANGED_EVENT,
  loadConversations,
} from "../ai/storedConversations";
import { KlideMark } from "../ai/icons";
import { conversationMark } from "../../modelIdentity";
import { linkedProjectForPath, normalizeProjectPath } from "../../projectPaths";
import { useNeedsYouIds } from "../../runAttention";
import { getRunningConversationIds, subscribeRunningConversations } from "../../runningConversations";
import { morph } from "../../morph";
import { noteTabSwitch, transcriptFor } from "./tabSwitchMotion";
import { CloseIcon, FolderIcon, FolderOpenIcon, NewTaskIcon } from "../../icons";

/**
 * The Workspace strip — Focus's Workspace style puts every open project
 * across the top of the window, each as a grey folder holding its
 * conversations.
 *
 * - A project shows open while it is on screen (it is the Workspace, or the
 *   split half's conversation belongs to it) and folded otherwise; clicking
 *   its name pins your choice until the strip remounts.
 * - Folded, it is just the folder and its name — plus the mark of any of its
 *   conversations that needs you, so a question elsewhere is never hidden.
 * - The conversation on screen is not a pill: the canvas card grows up into
 *   the strip to meet it (`.klide-ws-current`), and picking another one slides
 *   that tab across. Every change here goes through `morph`.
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
  /** The conversation in the split half, if any. It shows raised. */
  splitId: string | null;
  /** Open a conversation; `split` when ⌘ was held. */
  onOpenConversation: (convo: Conversation, split: boolean) => void;
  /** "+" at the end of a group: the new-task screen, in that project. */
  onNewTask: (root: string) => void;
  /** The trailing "+": open another project. */
  onOpenProject: () => void;
  /** Remove a project from the strip (history and recents untouched). */
  onCloseProject: (root: string) => void;
};

/** How many conversations an open group shows. Conversations that need you,
 *  are running, or are on screen always keep their place. */
const GROUP_LIMIT = 4;

function basename(path: string): string {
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

function useRunningIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeRunningConversations, getRunningConversationIds);
}

/** The widest a conversation may be, and the narrowest (its logo). */
const RUN_MAX = 180;
const RUN_MIN = 34;
/** Below this cap a title would show a letter or two, so snap to the logo. */
const RUN_SNAP = 76;

/**
 * Fit the strip to the window by lowering one shared cap on conversation
 * width (`--ws-run-max`): the largest cap at which nothing overflows, found by
 * bisection. Project names never shrink; at worst every conversation is its
 * logo and the strip scrolls. Re-fits on every render (content changed) and
 * whenever the strip is resized.
 */
/** `layoutKey` names everything that changes the strip's natural width — the
 *  groups, their folds, the tabs shown and their titles. The fit forces several
 *  layouts, so it runs when that changes (and on resize), not on every render:
 *  a tab switch that moves nothing used to pay for a full re-fit. */
function useFitStrip(ref: React.RefObject<HTMLElement | null>, layoutKey: string) {
  const fit = () => {
    const el = ref.current;
    if (!el) return;
    const set = (v: number) => el.style.setProperty("--ws-run-max", `${v}px`);
    const before = el.style.getPropertyValue("--ws-run-max") || `${RUN_MAX}px`;
    // Measure with the width transition off — mid-transition widths would
    // lie to the bisection — then hand the result back to it so the tabs
    // ease to their new width instead of jumping.
    el.dataset.fitting = "";
    set(RUN_MAX);
    let next = RUN_MAX;
    if (el.scrollWidth > el.clientWidth) {
      let lo = RUN_MIN, hi = RUN_MAX;
      while (hi - lo > 2) {
        const mid = Math.floor((lo + hi) / 2);
        set(mid);
        if (el.scrollWidth <= el.clientWidth) lo = mid;
        else hi = mid;
      }
      // A title cut to a letter or two ("V…") is noise: below this, the
      // conversations are their logo alone.
      next = lo < RUN_SNAP ? RUN_MIN : lo;
    }
    el.style.setProperty("--ws-run-max", before);
    void el.offsetWidth;
    delete el.dataset.fitting;
    set(next);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(fit, [layoutKey]);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => fit());
    ro.observe(el);
    // A folder's drawer eases open over ~600 ms, and the fit can only measure
    // it at its final width once it gets there: re-fit when any drawer's
    // slide ends. (Folds the strip opens on its own — switching to another
    // project's conversation — have no click to hang this on.)
    const onSlideEnd = (e: TransitionEvent) => {
      if (e.propertyName !== "grid-template-columns") return;
      if (!(e.target as Element).classList?.contains("klide-ws-drawer")) return;
      fit();
    };
    el.addEventListener("transitionend", onSlideEnd);
    return () => {
      ro.disconnect();
      el.removeEventListener("transitionend", onSlideEnd);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

function Mark({ convo, size = 15 }: { convo: Conversation; size?: number }) {
  return conversationMark(convo.model, convo.provider, size)?.node ?? <KlideMark size={size} />;
}

/** The conversations an open group shows: newest first, capped, with the ones
 *  that must stay visible claiming their slots before the newest fill in. */
export function groupConversations(
  all: readonly Conversation[],
  keep: (id: string) => boolean,
  limit = GROUP_LIMIT,
): Conversation[] {
  const newest = [...all].sort((a, b) => b.updatedAt - a.updatedAt);
  if (newest.length <= limit) return newest;
  const kept = newest.filter((c) => keep(c.id)).slice(0, limit);
  const fill = newest.filter((c) => !keep(c.id)).slice(0, limit - kept.length);
  const ids = new Set([...kept, ...fill].map((c) => c.id));
  return newest.filter((c) => ids.has(c.id));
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

/** The strip's reachable buttons, in order — not those in a folded drawer. */
function stripButtons(strip: HTMLElement): HTMLButtonElement[] {
  return [...strip.querySelectorAll<HTMLButtonElement>("button")].filter(
    (b) => !b.closest("[inert]") && !b.disabled,
  );
}

/** What a screen reader hears after a conversation's title and agent. */
export function runStatus(s: { current: boolean; split: boolean; needsYou: boolean; running: boolean }): string[] {
  const out: string[] = [];
  if (s.current) out.push("open");
  else if (s.split) out.push("open beside");
  if (s.needsYou) out.push("needs you");
  else if (s.running) out.push("working");
  return out;
}

export function waitingPhrase(n: number): string {
  return n === 1 ? "1 conversation needs you" : `${n} conversations need you`;
}

export function WorkspaceStrip({
  projects,
  activeRoot,
  primaryId,
  splitId,
  onOpenConversation,
  onNewTask,
  onOpenProject,
  onCloseProject,
}: WorkspaceStripProps) {
  const convos = useStoredConversations();
  const needsYou = useNeedsYouIds();
  const running = useRunningIds();
  const stripRef = useRef<HTMLElement>(null);
  const [pinnedFold, setPinnedFold] = useState<Record<string, boolean>>({});
  /** Groups mid-fold: their drawer clips while it slides, then lets the
   *  current tab's flares out again once it has settled. */
  const [sliding, setSliding] = useState<Record<string, boolean>>({});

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
    const visible = groupConversations(
      list,
      (id) => shownIds.has(id) || needsYou.has(id) || running.has(id),
    );
    return { rawRoot, root, list, folded, waiting, visible };
  });
  useFitStrip(
    stripRef,
    groups
      .map((g) => `${g.root}|${g.folded ? 1 : 0}|${g.waiting.length}|${g.visible.map((c) => `${c.id}:${c.title}`).join(",")}`)
      .join("\n"),
  );

  return (
    <nav
      ref={stripRef}
      className="klide-ws-strip"
      aria-label="Open projects"
      data-tauri-drag-region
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
                setSliding((s) => ({ ...s, [root]: true }));
                setPinnedFold((p) => ({ ...p, [root]: !folded }));
              }}
            >
              {folded ? <FolderIcon size={16} /> : <FolderOpenIcon size={16} />}
              <span className="klide-ws-folder-name">{name}</span>
              {folded && waiting.length > 0 && (
                <>
                  <span className="klide-ws-waiting" aria-hidden>
                    {waiting.map((c) => (
                      <span key={c.id} className="klide-ws-waiting-mark" title={`${c.title || "A conversation"} needs you`}>
                        <Mark convo={c} size={14} />
                      </span>
                    ))}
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
                  setSliding((s) => ({ ...s, [root]: false }));
              }}
            >
              <div className="klide-ws-drawer-inner">
                {visible.map((c, i) => {
                  const current = c.id === primaryId;
                  const split = !current && c.id === splitId;
                  const title = c.title || "Untitled conversation";
                  const label = conversationMark(c.model, c.provider)?.label;
                  const status = runStatus({ current, split, needsYou: needsYou.has(c.id), running: running.has(c.id) });
                  return (
                    <button
                      key={c.id}
                      type="button"
                      aria-current={current ? "page" : undefined}
                      className={current ? "klide-ws-run klide-ws-current" : "klide-ws-run"}
                      data-raised={split || undefined}
                      title={[title, label, ...status].filter(Boolean).join(" · ") + (current ? "" : " — ⌘-click to open beside")}
                      style={{ ...vt(current ? "ws-current" : transitionName("ws-run", c.id)), "--i": i } as CSSProperties}
                      onClick={(e) => {
                        // A tab switch swaps in place, like a browser tab: no
                        // snapshot morph, which would hold input for its whole
                        // run. The tab you are on is already open.
                        if (current && !e.metaKey) return;
                        if (!e.metaKey) {
                          // Which side the new tab sits on, so the chat slides in from it.
                          const runs = Array.from(stripRef.current?.querySelectorAll(".klide-ws-run") ?? []);
                          const from = runs.findIndex((r) => r.getAttribute("aria-current") === "page");
                          const to = runs.indexOf(e.currentTarget);
                          noteTabSwitch(from >= 0 && to < from ? "left" : "right", transcriptFor(primaryId));
                        }
                        onOpenConversation(c, e.metaKey);
                      }}
                      onKeyDown={(e) => {
                        // ⌘↩ is the keyboard's ⌘-click: open beside.
                        if (e.key === "Enter" && e.metaKey) {
                          e.preventDefault();
                          onOpenConversation(c, true);
                        }
                      }}
                    >
                      <span className="klide-ws-run-mark" aria-hidden>
                        <Mark convo={c} />
                      </span>
                      <span className="klide-ws-run-title">{title}</span>
                      {(label || status.length > 0) && (
                        <span className="visual-sr-only">
                          {[label, ...status].filter(Boolean).map((part) => `, ${part}`).join("")}
                        </span>
                      )}
                    </button>
                  );
                })}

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
