import { notify } from "../toast";
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  listMemory,
  listMemoryProposals,
  reviewMemoryProposal,
  readMemory,
  relativeMemoryTime,
  promoteToRule,
  tidyMemory,
  applyTidySuggestion,
  type MemoryEntry,
  type MemoryKind,
  type MemoryProposal,
  type TidySuggestion,
} from "../memory";
import { SparkleIcon } from "../icons";
import { ModelPicker, modelLabel } from "./ai/ModelPicker";
import { InlineMenu } from "./InlineMenu";
import { ProviderLogo } from "./ai/icons";
import { providerMenuOptions, type ProviderRowActions } from "./providerMenuViews";
import { useProviderMenu } from "../hooks/useProviderMenu";
import type { ProviderMenuGroupKey } from "../agent/providerMenu";
import { listProviderModels } from "../ipc/aiProviders";
import { defaultModelForProvider, providerName } from "../agent/providers";
import type { ProviderId } from "../agent/types";
import {
  matchesMemoryQuery,
  memoryMatchNote,
  parseMemoryQuery,
} from "../memorySearch";
import { useSlidingHighlight } from "../hooks/useSlidingHighlight";
import {
  DetailAction,
  Highlight,
  NavRail,
  PencilIcon,
  SearchIcon,
  SectionLabel,
  ViewToggle,
  fieldStyle,
  labelStyle,
  renderMarkdown,
  type NavItem,
} from "./library/parts";

// Project Memory as the Library's Memory tab — the same body as Skills: the
// command menu's field on top, the sections on the left, the list beside
// them, and the page. Saved notes group by kind; proposals wait under
// "To review" and are kept or dismissed from their page.

type Props = {
  workspaceRoot: string | null;
  /** Open a memory entry's raw markdown as an editor tab. */
  onOpenInEditor?: (path: string, content: string) => void;
  /** Open a source file referenced by a memory entry. */
  onOpenTouchedFile?: (path: string) => void;
  /** Bumped when the AI panel writes a new entry, to force a refresh. */
  refreshKey?: number;
  initialDraftId?: string | null;
  /** The model Tidy up sends the notes to (the app's current default). */
  tidyModel?: { provider: string; model: string; label: string } | null;
  /** Settings › API keys, offered on a hosted provider the menu shows keyless. */
  onOpenKeySettings?: () => void;
  /** The dialog this panel sits in; Tidy's menus mount there. */
  portalContainer?: HTMLElement | null;
};

type View = "saved" | "review" | "tidy";
type TidyItem = { key: string; suggestion: TidySuggestion };

/* ------------------------------------------------------------------ icons */

function NavSavedIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 3.5h12a1 1 0 0 1 1 1v16l-7-4-7 4v-16a1 1 0 0 1 1-1z" />
    </svg>
  );
}
function NavReviewIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 13.5l2.6-7.2A1.5 1.5 0 0 1 7.5 5.3h9a1.5 1.5 0 0 1 1.4 1l2.6 7.2" />
      <path d="M3.5 13.5V18a1.5 1.5 0 0 0 1.5 1.5h14a1.5 1.5 0 0 0 1.5-1.5v-4.5h-5l-1.5 2.5h-4L8.5 13.5z" />
    </svg>
  );
}

/** A proposal waiting in the review inbox. */
type MemoryDraft = MemoryProposal;

/* ------------------------------------------------------------- vocabulary */

const KIND_ORDER: MemoryKind[] = ["decision", "fact", "handoff"];
const KIND_GROUP: Record<MemoryKind, string> = {
  decision: "Decisions",
  fact: "Facts",
  handoff: "Handoffs",
};
const KIND_ONE: Record<MemoryKind, string> = {
  decision: "Decision",
  fact: "Fact",
  handoff: "Handoff",
};

/** "3d ago" → "3d": the row's hint column is narrow and always about age. */
function age(ts: number): string {
  const t = relativeMemoryTime(ts);
  return t === "just now" ? "now" : t.replace(/ ago$/, "");
}

/** One line under a row's title — what it says beyond its title, if anything. */
function summaryOf(e: { title: string; goal: string; notes: string }): string | null {
  const title = e.title.trim().toLowerCase();
  for (const text of [e.goal, e.notes]) {
    const t = text.trim();
    if (t && t.toLowerCase() !== title) return t.split("\n")[0];
  }
  return null;
}

/** A saved note's body as markdown — its lists under small headings, then its
 *  free notes. The title and goal are drawn above the paper, not repeated. */
function noteMarkdown(e: MemoryEntry): string {
  const parts: string[] = [];
  const list = (heading: string, items: string[]) => {
    if (items.length) parts.push(`### ${heading}\n${items.map((i) => `- ${i}`).join("\n")}`);
  };
  list("Decisions", e.decisions);
  list("Plan", e.plan);
  list("Next steps", e.nextSteps);
  if (e.notes.trim()) parts.push(e.notes.trim());
  return parts.join("\n\n");
}

/* ============================================================== panel === */

export function MemoryPanel({
  workspaceRoot,
  onOpenInEditor,
  onOpenTouchedFile,
  refreshKey = 0,
  initialDraftId = null,
  tidyModel = null,
  onOpenKeySettings,
  portalContainer,
}: Props) {
  const [view, setView] = useState<View>(initialDraftId ? "review" : "saved");
  const [entries, setEntries] = useState<MemoryEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [rawContent, setRawContent] = useState<string | null>(null);
  const [rawLoading, setRawLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [rawView, setRawView] = useState(false);
  const [savingDraftId, setSavingDraftId] = useState<string | null>(null);
  const [selectedDraftId, setSelectedDraftId] = useState<string | null>(initialDraftId);
  // Tidy up: suggestions live only in this panel until applied or skipped.
  const [tidyItems, setTidyItems] = useState<TidyItem[]>([]);
  const [tidyRan, setTidyRan] = useState(false);
  const [tidyRunning, setTidyRunning] = useState(false);
  const [tidyError, setTidyError] = useState<string | null>(null);
  const [selectedTidyKey, setSelectedTidyKey] = useState<string | null>(null);
  const [applyingTidy, setApplyingTidy] = useState(false);
  const [tidyOpened, setTidyOpened] = useState(false);
  // Tidy's own model: remembered across sessions, seeded from the app's current one.
  const [tidyChoice, setTidyChoice] = useState<TidyChoice | null>(() => readTidyChoice() ?? tidyModel);
  useEffect(() => { if (!tidyChoice && tidyModel) setTidyChoice(tidyModel); }, [tidyChoice, tidyModel]);
  function chooseTidy(next: TidyChoice) {
    setTidyChoice(next);
    try { localStorage.setItem(TIDY_CHOICE_KEY, JSON.stringify(next)); } catch { /* private mode: keep it for this session */ }
  }

  // A lesson proposed while the Library is open lands on its page.
  useEffect(() => {
    if (!initialDraftId) return;
    setView("review");
    setSelectedDraftId(initialDraftId);
  }, [initialDraftId]);

  // The one review inbox: lessons agents proposed and lessons drafted after
  // a run, each waiting for Keep or Dismiss.
  const [proposals, setProposals] = useState<MemoryDraft[]>([]);
  const [proposalError, setProposalError] = useState<string | null>(null);
  // Bumped by every Keep / Dismiss: a poll that started before one lands
  // carries the old inbox and must not put the reviewed proposal back.
  const reviewGeneration = useRef(0);
  // Pending proposals survive panel closure and process restarts. Poll only
  // while this review surface is mounted; avoid stale results on workspace switches.
  useEffect(() => {
    if (!workspaceRoot) { setProposals([]); return; }
    let disposed = false;
    async function load() {
      const generation = reviewGeneration.current;
      try {
        const items = await listMemoryProposals(workspaceRoot!);
        if (disposed || generation !== reviewGeneration.current) return;
        setProposalError(null);
        // Same inbox → same array, so an idle poll re-renders nothing.
        setProposals((current) =>
          current.length === items.length && current.every((p, i) => p.draftId === items[i].draftId)
            ? current
            : items.map((p) => ({ ...p, workspaceRoot: workspaceRoot! })),
        );
      } catch (err) {
        if (!disposed) setProposalError(String(err));
      }
    }
    void load();
    const timer = setInterval(() => void load(), 2000);
    return () => { disposed = true; clearInterval(timer); };
  }, [workspaceRoot]);
  const drafts = proposals;
  // A failed inbox poll clears itself on the next good one; an action's
  // error stays until the next action.
  const shownError = error ?? proposalError;

  async function refresh() {
    if (!workspaceRoot) return;
    setError(null);
    try {
      const list = await listMemory(workspaceRoot);
      setEntries(list);
      setSelectedId((current) => (list.some((e) => e.id === current) ? current : (list[0]?.id ?? null)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    void refresh();
  }, [workspaceRoot, refreshKey]);

  // Make a kept note a rule; the updated note replaces its row.
  async function makeRule(entry: MemoryEntry, rule: string) {
    if (!workspaceRoot) return;
    const updated = await promoteToRule(workspaceRoot, entry.id, rule);
    setEntries((list) => list.map((e) => (e.id === updated.id ? updated : e)));
  }

  // Keep a draft: write it to durable memory and drop it. The next proposal
  // opens in its place; the last one hands over to the note it became.
  async function acceptDraft(draft: MemoryDraft) {
    if (!workspaceRoot || savingDraftId) return;
    setSavingDraftId(draft.draftId);
    try {
      const { draftId } = draft;
      reviewGeneration.current += 1;
      const entry = await reviewMemoryProposal(workspaceRoot, draftId, { title: draft.title, notes: draft.notes, goal: draft.goal, decisions: draft.decisions });
      setProposals((items) => items.filter((p) => p.draftId !== draftId));
      const next = drafts.find((d) => d.draftId !== draftId) ?? null;
      setSelectedDraftId(next?.draftId ?? null);
      await refresh();
      if (!next) {
        setView("saved");
        if (entry) setSelectedId(entry.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingDraftId(null);
    }
  }

  async function dismissDraft(draft: MemoryDraft) {
    if (!workspaceRoot || savingDraftId) return;
    setSavingDraftId(draft.draftId);
    try {
      reviewGeneration.current += 1;
      // An interrupted Keep had already saved it: say so rather than
      // pretend the lesson is gone.
      const saved = await reviewMemoryProposal(workspaceRoot, draft.draftId, null);
      setProposals((items) => items.filter((p) => p.draftId !== draft.draftId));
      if (saved) {
        notify(`"${saved.title}" was already saved to Foundations.`, { tone: "warn" });
        await refresh();
      }
      setSelectedDraftId(drafts.find((d) => d.draftId !== draft.draftId)?.draftId ?? null);
    } catch (err) {
      setError(String(err));
    } finally {
      setSavingDraftId(null);
    }
  }

  async function runTidy() {
    if (!workspaceRoot || !tidyChoice || tidyRunning || applyingTidy) return;
    setView("tidy");
    setTidyRunning(true);
    setTidyError(null);
    try {
      const found = await tidyMemory(workspaceRoot, tidyChoice.provider, tidyChoice.model);
      const stamp = Date.now();
      const items = found.map((suggestion, i) => ({ key: `tidy-${stamp}-${i}`, suggestion }));
      setTidyItems(items);
      setSelectedTidyKey(items[0]?.key ?? null);
    } catch (err) {
      setTidyItems([]);
      setTidyError(err instanceof Error ? err.message : String(err));
    } finally {
      setTidyRan(true);
      setTidyRunning(false);
    }
  }

  // Apply (possibly edited) or skip one suggestion; the next one opens.
  async function settleTidy(item: TidyItem, apply: TidySuggestion | null) {
    if (!workspaceRoot || applyingTidy) return;
    setApplyingTidy(true);
    try {
      if (apply) await applyTidySuggestion(workspaceRoot, apply);
      const rest = tidyItems.filter((t) => t.key !== item.key);
      setTidyItems(rest);
      setSelectedTidyKey(rest[0]?.key ?? null);
      if (apply) await refresh();
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), { tone: "warn" });
    } finally {
      setApplyingTidy(false);
    }
  }

  // Load raw markdown on selection (for the "Source" view).
  useEffect(() => {
    let cancelled = false;
    const entry = entries.find((e) => e.id === selectedId);
    if (!workspaceRoot || !entry) {
      setRawContent(null);
      return;
    }
    setRawLoading(true);
    setRawContent(null);
    readMemory(workspaceRoot, entry.relPath)
      .then((c) => { if (!cancelled) setRawContent(c); })
      .catch(() => { if (!cancelled) setRawContent(null); })
      .finally(() => { if (!cancelled) setRawLoading(false); });
    return () => { cancelled = true; };
  }, [workspaceRoot, selectedId, entries]);

  // Memory search: bare terms match anywhere; `file:` / `run:` /
  // `decision:` scope to that facet (see memorySearch.ts).
  const parsedQuery = useMemo(() => parseMemoryQuery(query), [query]);
  const filtered = useMemo(() => {
    if (!query.trim()) return entries;
    return entries.filter((e) => matchesMemoryQuery(e, parsedQuery));
  }, [entries, query, parsedQuery]);
  const filteredDrafts = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return drafts;
    return drafts.filter((d) => [d.title, d.notes, d.goal, d.why ?? ""].some((t) => t.toLowerCase().includes(q)));
  }, [drafts, query]);

  // The list in the order it is drawn, so ↑ / ↓ follow the rows on screen.
  const groups = useMemo(
    () => KIND_ORDER
      .map((kind) => ({ kind, label: KIND_GROUP[kind], items: filtered.filter((e) => e.kind === kind) }))
      .filter((g) => g.items.length > 0),
    [filtered],
  );
  const orderedIds = view === "saved"
    ? groups.flatMap((g) => g.items.map((e) => e.id))
    : view === "tidy"
      ? tidyItems.map((t) => t.key)
      : filteredDrafts.map((d) => d.draftId);

  // The review page always shows a proposal while there is one.
  useEffect(() => {
    if (view !== "review") return;
    if (!drafts.some((d) => d.draftId === selectedDraftId)) setSelectedDraftId(drafts[0]?.draftId ?? null);
  }, [view, drafts, selectedDraftId]);

  const selected = view === "saved" ? entries.find((e) => e.id === selectedId) ?? null : null;
  const selectedDraft = view === "review" ? drafts.find((d) => d.draftId === selectedDraftId) ?? null : null;
  const selectedTidy = view === "tidy" ? tidyItems.find((t) => t.key === selectedTidyKey) ?? null : null;

  function select(id: string) {
    if (view === "saved") { setSelectedId(id); setRawView(false); }
    else if (view === "tidy") setSelectedTidyKey(id);
    else setSelectedDraftId(id);
  }
  function step(delta: 1 | -1) {
    if (orderedIds.length === 0) return;
    const current = view === "saved" ? selectedId : view === "tidy" ? selectedTidyKey : selectedDraftId;
    const at = current ? orderedIds.indexOf(current) : -1;
    select(orderedIds[at < 0 ? 0 : Math.max(0, Math.min(orderedIds.length - 1, at + delta))]);
  }

  /** "Browse by" from a page: filter saved notes by this run / file. */
  function searchFacet(facetQuery: string) {
    setView("saved");
    setQuery(facetQuery);
  }

  async function openInEditor(entry: MemoryEntry) {
    if (!onOpenInEditor || !workspaceRoot) return;
    try {
      const content = await readMemory(workspaceRoot, entry.relPath);
      onOpenInEditor(entry.path, content);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const navItems: NavItem<View>[] = [
    { id: "saved", label: "Saved", icon: <NavSavedIcon />, count: entries.length },
    { id: "review", label: "To review", icon: <NavReviewIcon />, count: drafts.length },
    ...(tidyOpened || tidyRan || tidyRunning ? [{ id: "tidy" as View, label: "Suggestions", icon: <SparkleIcon size={15} />, count: tidyRunning ? null : tidyItems.length }] : []),
  ];
  // The rail action opens the setup (model + Start); the run starts from there.
  const tidyAction = workspaceRoot
    ? { label: tidyRunning ? "Tidying…" : "Tidy up", icon: <SparkleIcon size={15} />, onClick: () => { setTidyOpened(true); setView("tidy"); setSelectedTidyKey(null); } }
    : undefined;
  const titleOf = (id: string) => entries.find((e) => e.id === id)?.title ?? id;

  const activeKey = view === "saved" ? selectedId : view === "tidy" ? selectedTidyKey : selectedDraftId;
  const hl = useSlidingHighlight(activeKey, `${view}|${orderedIds.join("|")}`);

  return (
    <div className="klide-skills" data-embedded role="region" aria-label="Foundations">
      <div className="klide-cmd-header">
        <SearchIcon />
        <input
          className="klide-cmd-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); step(1); }
            else if (e.key === "ArrowUp") { e.preventDefault(); step(-1); }
          }}
          placeholder={view === "saved" ? "Search Foundations…" : "Search proposals…"}
          title={view === "saved" ? "Narrow with file:, run: or decision:" : undefined}
          spellCheck={false}
          autoComplete="off"
          aria-label={view === "saved" ? "Search Foundations" : "Search proposals"}
        />
        {query.trim() && view === "saved" && <span className="klide-cmd-hint">file: · run: · decision:</span>}
      </div>

      <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
        <nav aria-label="Sections" className="klide-skills-column" style={{ width: 196 }}>
          <NavRail navItems={navItems} tab={view} onTabChange={setView} action={tidyAction} />
        </nav>

        <main style={{ flex: 1, minWidth: 0, display: "flex" }} className="skills-tab-in" key={view}>
          <aside aria-label={view === "saved" ? "Saved memories" : "Proposed memories"} className="klide-skills-column" style={{ width: 300 }}>
            <div className="klide-skills-list" role="listbox" aria-label={view === "saved" ? "Memories" : "Proposals"} {...hl.list}>
              <Highlight at={hl.indicator} />
              {!workspaceRoot ? (
                <ListNote>Open a folder to start a project memory.</ListNote>
              ) : view === "tidy" ? (
                tidyRunning ? (
                  <ListNote>{`Reading your notes with ${tidyChoice ? modelLabel(tidyChoice.model) : "the model"}…`}</ListNote>
                ) : tidyError ? (
                  <ListNote tone="error">{tidyError}</ListNote>
                ) : !tidyRan ? (
                  <ListNote>Choose a model, then start.</ListNote>
                ) : tidyItems.length === 0 ? (
                  <ListNote>Nothing left to tidy.</ListNote>
                ) : (
                  <>
                    <div className="klide-cmd-heading">Suggested</div>
                    {tidyItems.map((t) => {
                      const active = t.key === selectedTidyKey;
                      const s = t.suggestion;
                      const label = s.action === "merge" ? `Merge ${s.ids.length} notes`
                        : s.action === "updateRule" ? `Update rule: ${titleOf(s.id)}`
                        : s.action === "removeRule" ? `Remove rule: ${titleOf(s.id)}`
                        : `Retire: ${titleOf(s.id)}`;
                      const sub = s.action === "merge" ? s.title : s.why;
                      return (
                        <div
                          key={t.key}
                          {...hl.row(t.key)}
                          onClick={() => select(t.key)}
                          className="klide-cmd-option klide-skill-option"
                          role="option"
                          aria-selected={active}
                          data-active={active || undefined}
                        >
                          <div className="klide-skill-text">
                            <span>{label}</span>
                            {sub && <small title={sub}>{sub}</small>}
                          </div>
                        </div>
                      );
                    })}
                  </>
                )
              ) : shownError ? (
                <ListNote tone="error">{shownError}</ListNote>
              ) : view === "saved" ? (
                filtered.length === 0 ? (
                  <ListNote>
                    {entries.length === 0
                      ? "Useful lessons will appear here as you work. You choose what stays."
                      : `No memories matching "${query.trim()}"`}
                  </ListNote>
                ) : groups.map((group) => (
                  <Fragment key={group.label}>
                    <div className="klide-cmd-heading">{group.label}</div>
                    {group.items.map((e) => {
                      const active = e.id === selectedId;
                      const note = query.trim() ? memoryMatchNote(e, parsedQuery) : null;
                      const sub = note ?? summaryOf(e);
                      return (
                        <div
                          key={e.id}
                          {...hl.row(e.id)}
                          onClick={() => select(e.id)}
                          className="klide-cmd-option klide-skill-option"
                          role="option"
                          aria-selected={active}
                          data-active={active || undefined}
                        >
                          <div className="klide-skill-text">
                            <span>{e.title}</span>
                            {sub && <small title={sub}>{sub}</small>}
                          </div>
                          <span className="klide-cmd-hint">{e.ruleActive ? "Rule" : age(e.createdAtMs)}</span>
                        </div>
                      );
                    })}
                  </Fragment>
                ))
              ) : filteredDrafts.length === 0 ? (
                <ListNote>
                  {drafts.length === 0
                    ? "Nothing to review. Lessons Kit proposes wait here until you keep or dismiss them."
                    : `No proposals matching "${query.trim()}"`}
                </ListNote>
              ) : (
                <>
                  <div className="klide-cmd-heading">Proposed</div>
                  {filteredDrafts.map((d) => {
                    const active = d.draftId === selectedDraftId;
                    const sub = d.why?.trim() || summaryOf(d);
                    return (
                      <div
                        key={d.draftId}
                        {...hl.row(d.draftId)}
                        onClick={() => select(d.draftId)}
                        className="klide-cmd-option klide-skill-option"
                        role="option"
                        aria-selected={active}
                        data-active={active || undefined}
                      >
                        <div className="klide-skill-text">
                          <span>{d.title}</span>
                          {sub && <small title={sub}>{sub}</small>}
                        </div>
                        <span className="klide-cmd-hint">{age(d.createdAtMs)}</span>
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          </aside>

          <div style={{ flex: 1, minWidth: 0, overflow: "auto" }} className="skills-tab-in" key={selected?.id ?? selectedDraft?.draftId ?? selectedTidy?.key ?? "empty"}>
            {selectedTidy ? (
              <TidyReview
                suggestion={selectedTidy.suggestion}
                notes={entries}
                busy={applyingTidy}
                onApply={(edited) => void settleTidy(selectedTidy, edited)}
                onSkip={() => void settleTidy(selectedTidy, null)}
              />
            ) : selectedDraft ? (
              <DraftReview
                draft={selectedDraft}
                saving={savingDraftId !== null}
                onAccept={(edited) => void acceptDraft(edited)}
                onSkip={() => void dismissDraft(selectedDraft)}
              />
            ) : selected ? (
              <MemoryDetail
                entry={selected}
                rawView={rawView}
                setRawView={setRawView}
                rawContent={rawContent}
                rawLoading={rawLoading}
                onOpenInEditor={onOpenInEditor ? () => void openInEditor(selected) : undefined}
                onOpenTouchedFile={onOpenTouchedFile}
                onSearchRun={(runId) => searchFacet(`run:${runId}`)}
                onPromote={workspaceRoot ? (rule) => makeRule(selected, rule) : undefined}
              />
            ) : view === "tidy" && workspaceRoot ? (
              <TidySetup choice={tidyChoice} onChoose={chooseTidy} running={tidyRunning} disabled={applyingTidy} ran={tidyRan} onStart={() => void runTidy()} onOpenKeySettings={onOpenKeySettings} portalContainer={portalContainer} />
            ) : (
              <EmptyDetail view={view} />
            )}
          </div>
        </main>
      </div>
    </div>
  );
}

function ListNote({ children, tone }: { children: string; tone?: "error" }) {
  return (
    <div style={{ padding: "18px 12px", fontSize: 12, lineHeight: 1.55, color: tone === "error" ? "var(--danger)" : "var(--fg-dim)" }}>
      {children}
    </div>
  );
}

/* ============================================================ detail === */

function MemoryDetail({
  entry,
  rawView,
  setRawView,
  rawContent,
  rawLoading,
  onOpenInEditor,
  onOpenTouchedFile,
  onSearchRun,
  onPromote,
}: {
  entry: MemoryEntry;
  rawView: boolean;
  setRawView: (v: boolean) => void;
  rawContent: string | null;
  rawLoading: boolean;
  onOpenInEditor?: () => void;
  onOpenTouchedFile?: (path: string) => void;
  /** Filter the list to every note written from this run ("browse by run"). */
  onSearchRun?: (runId: string) => void;
  /** Absent without a workspace. Throws with a message the section shows. */
  onPromote?: (rule: string) => Promise<void>;
}) {
  const body = noteMarkdown(entry);
  const goal = entry.goal.trim();
  const showGoal = goal && goal.toLowerCase() !== entry.title.trim().toLowerCase();
  const raw = rawContent?.trim() ?? "";
  const lineCount = raw ? raw.split("\n").length : 0;
  return (
    <div style={{ padding: "32px 36px", maxWidth: 780 }}>
      {/* Title row */}
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <h1 style={{ flex: 1, minWidth: 0, margin: 0, fontSize: 22, fontWeight: 600, color: "var(--fg-strong)", letterSpacing: "-0.018em", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={entry.title}>
          {entry.title}
        </h1>
        {onOpenInEditor && (
          <DetailAction label="Open in editor" onClick={onOpenInEditor}><PencilIcon /></DetailAction>
        )}
      </div>

      {/* Meta strip */}
      <div style={{ marginTop: 12, display: "flex", flexWrap: "wrap", rowGap: 6, columnGap: 22, alignItems: "center", fontSize: 12, color: "var(--fg-subtle)" }}>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--fg-dim)" }}>{KIND_ONE[entry.kind] ?? entry.kind}</span>
        <span>Written {relativeMemoryTime(entry.createdAtMs)}</span>
        {(entry.provider || entry.model) && (
          <span>{[entry.provider, entry.model].filter(Boolean).join(" · ")}</span>
        )}
        {entry.runId && (
          <button
            onClick={onSearchRun ? () => onSearchRun(entry.runId!) : undefined}
            title="Show every note written from this run"
            className="memory-run-link"
          >
            run {entry.runId.length > 18 ? `${entry.runId.slice(0, 18)}…` : entry.runId}
          </button>
        )}
      </div>

      <RuleSection key={entry.id} entry={entry} onPromote={onPromote} onOpenFile={onOpenTouchedFile} />

      {showGoal && (
        <blockquote className="klide-quote" style={{ marginTop: 20, fontSize: 13 }}>
          {goal}
        </blockquote>
      )}

      {/* Files touched — the Skills page's tool list, but each opens */}
      {entry.filesTouched.length > 0 && (
        <section style={{ marginTop: 28 }}>
          <SectionLabel>Files touched</SectionLabel>
          <div style={{ marginTop: 12, display: "flex", flexWrap: "wrap", rowGap: 8, columnGap: 22, fontSize: 11.5, fontFamily: "var(--font-mono)", color: "var(--fg)" }}>
            {entry.filesTouched.map((path) => onOpenTouchedFile ? (
              <button key={path} title={`Open ${path}`} onClick={() => onOpenTouchedFile(path)} className="memory-file-link">{path}</button>
            ) : (
              <span key={path} style={{ whiteSpace: "nowrap" }}>{path}</span>
            ))}
          </div>
        </section>
      )}

      {/* The note on paper */}
      <section style={{ marginTop: 32 }}>
        <div style={{ display: "flex", alignItems: "center" }}>
          <SectionLabel>Note</SectionLabel>
          <div style={{ flex: 1 }} />
          <ViewToggle raw={rawView} onChange={setRawView} />
        </div>
        <div className="klide-paper" style={{ marginTop: 10 }}>
          <div className="klide-paper-header">
            <span style={{ color: "var(--fg-subtle)", fontFamily: "var(--font-mono)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={entry.relPath}>{entry.relPath}</span>
            <span style={{ flex: 1 }} />
            {raw && <>
              <span style={{ color: "var(--fg-dim)", flexShrink: 0 }}>{lineCount} {lineCount === 1 ? "line" : "lines"}</span>
              <span style={{ color: "var(--fg-dim)", marginLeft: 10, flexShrink: 0 }}>{raw.length} chars</span>
            </>}
          </div>
          <div style={{ padding: "18px 26px" }}>
            {rawView ? (
              rawLoading ? (
                <div style={{ color: "var(--fg-subtle)", fontSize: 13 }}>Loading source…</div>
              ) : rawContent ? (
                <pre style={{ margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "var(--font-mono)", fontSize: 12, lineHeight: 1.7, color: "var(--fg)" }}>{rawContent}</pre>
              ) : (
                <div style={{ color: "var(--fg-subtle)", fontSize: 13 }}>Could not read the source file.</div>
              )
            ) : body ? (
              <div>{renderMarkdown(body)}</div>
            ) : (
              <div style={{ color: "var(--fg-subtle)", fontSize: 13 }}>{showGoal ? "Nothing more than its goal." : "This note has no content yet."}</div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

/* ============================================================== rule === */

/** The rule's first draft: the note's first decision, else its first sentence. */
function ruleDraft(entry: MemoryEntry): string {
  const decision = entry.decisions.find((d) => d.trim());
  if (decision) return decision.trim();
  const text = (entry.notes.split(/\n#/)[0] || entry.goal || entry.title).replace(/\s+/g, " ").trim();
  const sentence = text.match(/^.*?[.!?](\s|$)/)?.[0] ?? text;
  return sentence.trim().slice(0, 300);
}

// A kept decision or fact can become a line in the project's rules file,
// which every agent reads. Below the title: a quiet action, the editor once
// asked, or where the rule lives now.
function RuleSection({ entry, onPromote, onOpenFile }: {
  entry: MemoryEntry;
  onPromote?: (rule: string) => Promise<void>;
  onOpenFile?: (path: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const file = entry.promotedTo ?? "AGENTS.md";
  const canPromote = !!onPromote && entry.reviewState === "reviewed" && entry.kind !== "handoff";
  const line = { marginTop: 14, fontSize: 12.5, color: "var(--fg-subtle)", display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" } as const;

  if (entry.ruleActive) {
    return (
      <div style={line}>
        <span>A rule in {file}. Every agent follows it, so it is no longer recalled from here.</span>
        {onOpenFile && (
          <button onClick={() => onOpenFile(file)} className="klide-button klide-button-ghost" style={{ minHeight: 28, padding: "0 10px" }}>Open {file}</button>
        )}
      </div>
    );
  }
  if (!canPromote) return null;
  if (!editing) {
    return (
      <div style={line}>
        {entry.rule && <span>Its rule was removed from {file}; it is recalled again when relevant.</span>}
        <button onClick={() => { setText(entry.rule ?? ruleDraft(entry)); setFailure(null); setEditing(true); }}
          className="klide-button klide-button-ghost" style={{ minHeight: 28, padding: "0 10px" }}>
          Make it a rule
        </button>
      </div>
    );
  }
  async function add() {
    if (!onPromote || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await onPromote(text);
      setEditing(false);
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section style={{ marginTop: 20 }}>
      <label htmlFor={`rule-${entry.id}`} style={labelStyle}>Rule</label>
      <textarea id={`rule-${entry.id}`} value={text} onChange={(e) => setText(e.target.value)} rows={3} autoFocus
        style={{ ...fieldStyle, resize: "vertical", lineHeight: 1.6 }} />
      <div style={{ marginTop: 8, fontSize: 12, color: failure ? "var(--danger)" : "var(--fg-subtle)" }}>
        {failure ?? "One short line per rule, up to five. Klide adds them near the top of AGENTS.md (or CLAUDE.md if that is your file). Nothing is committed."}
      </div>
      <div style={{ marginTop: 12, display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <button onClick={() => setEditing(false)} disabled={busy} className="klide-button klide-button-ghost" style={{ minHeight: 30, padding: "0 12px", color: "var(--fg-subtle)" }}>Cancel</button>
        <button onClick={() => void add()} disabled={busy || !text.trim()} className={text.trim() ? "klide-button klide-button-primary" : "klide-button klide-button-secondary"} style={{ minHeight: 30, padding: "0 14px" }}>
          {busy ? "Adding…" : "Add rule"}
        </button>
      </div>
    </section>
  );
}

/* ====================================================== draft review === */

// Editable review of a proposed memory — the Skills edit form's shape. Local
// state seeded from the draft (the page is keyed by draftId, so picking
// another remounts it fresh). Keep hands the edited note back to be written;
// Dismiss discards. Files touched stays read-only — it's extracted, not authored.
function DraftReview({
  draft,
  saving,
  onAccept,
  onSkip,
}: {
  draft: MemoryDraft;
  saving: boolean;
  onAccept: (edited: MemoryDraft) => void;
  onSkip: () => void;
}) {
  const [title, setTitle] = useState(draft.title);
  const [goal, setGoal] = useState(draft.goal);
  const [notes, setNotes] = useState(draft.notes);
  const [decisionsText, setDecisionsText] = useState(draft.decisions.join("\n"));
  const canKeep = title.trim().length > 0;
  // A proposal often repeats its title as goal and decision; then those
  // fields fold away rather than read as the same line three times.
  const echoesTitle = [draft.goal, ...draft.decisions].every((t) => !t.trim() || t.trim() === draft.title.trim());

  function accept() {
    onAccept({
      ...draft,
      title: title.trim() || "Untitled session",
      goal: goal.trim(),
      notes: notes.trim(),
      decisions: decisionsText
        .split("\n")
        .map((l) => l.replace(/^[-*]\s+/, "").trim())
        .filter(Boolean),
    });
  }

  const id = (name: string) => `mr-${name}-${draft.draftId}`;
  return (
    <div style={{ padding: "32px 36px", maxWidth: 720 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <h2 style={{ flex: 1, minWidth: 0, margin: 0, fontSize: 19, fontWeight: 600, color: "var(--fg-strong)", letterSpacing: "-0.014em" }}>
          Keep this lesson?
        </h2>
        <button onClick={onSkip} disabled={saving} className="klide-button klide-button-ghost" style={{ minHeight: 30, padding: "0 12px", color: "var(--fg-subtle)" }}
          onMouseEnter={(e) => { e.currentTarget.style.color = "var(--fg-strong)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.color = "var(--fg-subtle)"; }}>
          Dismiss
        </button>
        <button
          onClick={accept}
          disabled={saving || !canKeep}
          className={canKeep ? "klide-button klide-button-primary" : "klide-button klide-button-secondary"}
          style={{ minHeight: 30, padding: "0 14px" }}
        >
          {saving ? "Keeping…" : "Keep"}
        </button>
      </div>
      <div style={{ marginTop: 10, display: "flex", flexWrap: "wrap", rowGap: 6, columnGap: 22, alignItems: "center", fontSize: 12, color: "var(--fg-subtle)" }}>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--fg-dim)" }}>{KIND_ONE[draft.kind] ?? draft.kind}</span>
        <span>Proposed {relativeMemoryTime(draft.createdAtMs)}</span>
        {draft.evidence.startsWith("From the conversation:") && <span>after a finished run</span>}
      </div>
      {draft.why?.trim() && (
        <blockquote className="klide-quote" style={{ marginTop: 18, fontSize: 13, WebkitLineClamp: 3 }}>
          {draft.why.trim()}
        </blockquote>
      )}

      <div style={{ marginTop: 26, marginBottom: 18 }}>
        <label style={labelStyle} htmlFor={id("title")}>Title</label>
        <input id={id("title")} value={title} onChange={(e) => setTitle(e.target.value)} style={fieldStyle} />
      </div>
      <div style={{ marginBottom: 18 }}>
        <label style={labelStyle} htmlFor={id("notes")}>What to remember</label>
        <textarea id={id("notes")} value={notes} onChange={(e) => setNotes(e.target.value)} rows={5}
          style={{ ...fieldStyle, minHeight: 110, resize: "vertical", lineHeight: 1.65 }} />
      </div>
      <details className="memory-more" open={!echoesTitle}>
        <summary>Goal and decisions</summary>
        <div style={{ marginTop: 14, marginBottom: 18 }}>
          <label style={labelStyle} htmlFor={id("goal")}>Goal</label>
          <input id={id("goal")} value={goal} onChange={(e) => setGoal(e.target.value)} style={fieldStyle} />
        </div>
        <div style={{ marginBottom: 22 }}>
          <label style={labelStyle} htmlFor={id("decisions")}>Decisions, one per line</label>
          <textarea id={id("decisions")} value={decisionsText} onChange={(e) => setDecisionsText(e.target.value)} rows={3}
            style={{ ...fieldStyle, resize: "vertical", lineHeight: 1.65 }} />
        </div>
      </details>

      {draft.filesTouched.length > 0 && (
        <section style={{ marginBottom: 22 }}>
          <SectionLabel>Files touched</SectionLabel>
          <div style={{ marginTop: 10, display: "flex", flexWrap: "wrap", rowGap: 8, columnGap: 22, fontSize: 11.5, fontFamily: "var(--font-mono)", color: "var(--fg)" }}>
            {draft.filesTouched.map((path) => <span key={path} style={{ whiteSpace: "nowrap" }}>{path}</span>)}
          </div>
        </section>
      )}

      {(draft.evidence?.trim() || draft.sourceRefs.length > 0) && (
        <section style={{ marginBottom: 26 }}>
          <SectionLabel>Evidence</SectionLabel>
          <div className="klide-paper" style={{ marginTop: 10 }}>
            {draft.sourceRefs.length > 0 && (
              <div className="klide-paper-header">
                {draft.sourceRefs.map((ref) => (
                  <span key={ref.id} title={ref.id} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {ref.label ?? ref.sourceType} {ref.id.length > 14 ? `${ref.id.slice(0, 14)}…` : ref.id}
                  </span>
                ))}
              </div>
            )}
            {draft.evidence?.trim() && (
              <pre style={{ margin: 0, padding: "14px 18px", maxHeight: 220, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "var(--font-mono)", fontSize: 12, lineHeight: 1.7, color: "var(--fg)" }}>
                {draft.evidence.trim()}
              </pre>
            )}
          </div>
        </section>
      )}

    </div>
  );
}

/** The limits Rust holds a rule to (memory/rules.rs `check_rule`). */
function ruleFits(rule: string): boolean {
  const lines = rule.split("\n").filter((l) => l.trim());
  return lines.length > 0 && lines.length <= 5 && [...rule].length <= 600;
}

function TidyReview({
  suggestion,
  notes,
  busy,
  onApply,
  onSkip,
}: {
  suggestion: TidySuggestion;
  notes: MemoryEntry[];
  busy: boolean;
  onApply: (edited: TidySuggestion) => void;
  onSkip: () => void;
}) {
  const [title, setTitle] = useState(suggestion.action === "merge" ? suggestion.title : "");
  const [merged, setMerged] = useState(suggestion.action === "merge" ? suggestion.notes : "");
  const [rule, setRule] = useState(suggestion.action === "updateRule" ? suggestion.rule : "");
  const ids = suggestion.action === "merge" ? suggestion.ids : [suggestion.id];
  const sources = ids.map((id) => ({ id, entry: notes.find((e) => e.id === id) ?? null }));
  const isMerge = suggestion.action === "merge";
  const ruleNote = suggestion.action === "updateRule" || suggestion.action === "removeRule" ? sources[0]?.entry : null;
  const file = ruleNote?.promotedTo ?? "the rules file";
  const canApply = isMerge ? title.trim().length > 0 && merged.trim().length > 0
    : suggestion.action === "updateRule" ? ruleFits(rule)
    : true;
  const copy = {
    merge: { heading: "Merge these notes?", action: "Merge", note: "Writes one note in their place. The originals are hidden from recall and kept as files. If one of them is a rule, the new note keeps it." },
    retire: { heading: "Retire this note?", action: "Retire", note: "Hides it from recall. The file stays, marked stale." },
    updateRule: { heading: "Update this rule?", action: "Update rule", note: `Rewrites its lines in ${file}, inside Klide's section only. Nothing is committed.` },
    removeRule: { heading: "Remove this rule?", action: "Remove rule", note: `Takes its lines out of ${file}. The note stays and is recalled again when relevant.` },
  }[suggestion.action];

  function apply() {
    onApply(suggestion.action === "merge" ? { ...suggestion, title: title.trim(), notes: merged.trim() }
      : suggestion.action === "updateRule" ? { ...suggestion, rule: rule.trim() }
      : suggestion);
  }

  return (
    <div style={{ padding: "32px 36px", maxWidth: 720 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <h2 style={{ flex: 1, minWidth: 0, margin: 0, fontSize: 19, fontWeight: 600, color: "var(--fg-strong)", letterSpacing: "-0.014em" }}>
          {copy.heading}
        </h2>
        <button onClick={onSkip} disabled={busy} className="klide-button klide-button-ghost" style={{ minHeight: 30, padding: "0 12px", color: "var(--fg-subtle)" }}>
          Skip
        </button>
        <button onClick={apply} disabled={busy || !canApply} className={canApply ? "klide-button klide-button-primary" : "klide-button klide-button-secondary"} style={{ minHeight: 30, padding: "0 14px" }}>
          {busy ? "Applying…" : copy.action}
        </button>
      </div>
      <p style={{ margin: "10px 0 0", fontSize: 12, color: "var(--fg-subtle)", lineHeight: 1.55 }}>
        {copy.note}
      </p>
      {suggestion.why.trim() && (
        <blockquote className="klide-quote" style={{ marginTop: 18, fontSize: 13, WebkitLineClamp: 3 }}>
          {suggestion.why.trim()}
        </blockquote>
      )}

      <section style={{ marginTop: 24, marginBottom: 22 }}>
        <SectionLabel>{isMerge ? `${sources.length} notes` : "Note"}</SectionLabel>
        <div style={{ marginTop: 10, display: "grid", gap: 10 }}>
          {sources.map(({ id, entry }) => (
            <div key={id} className="klide-paper" style={{ padding: "12px 16px" }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: "var(--fg-strong)" }}>{entry?.title ?? id}</div>
              {entry && summaryOf(entry) && (
                <div style={{ marginTop: 4, fontSize: 12.5, lineHeight: 1.55, color: "var(--fg-subtle)" }}>{summaryOf(entry)}</div>
              )}
              {entry && <div style={{ marginTop: 6, fontSize: 11, color: "var(--fg-dim)" }}>{KIND_ONE[entry.kind] ?? entry.kind} · {relativeMemoryTime(entry.createdAtMs)}{entry.ruleActive ? ` · a rule in ${entry.promotedTo ?? "the rules file"}` : ""}</div>}
            </div>
          ))}
        </div>
      </section>

      {ruleNote?.rule && (
        <section style={{ marginBottom: 18 }}>
          <SectionLabel>{suggestion.action === "updateRule" ? "Rule now" : "Rule"}</SectionLabel>
          <pre style={{ margin: "10px 0 0", whiteSpace: "pre-wrap", fontFamily: "var(--font-mono)", fontSize: 12, lineHeight: 1.65, color: "var(--fg)" }}>{ruleNote.rule}</pre>
        </section>
      )}
      {suggestion.action === "updateRule" && (
        <div style={{ marginBottom: 18 }}>
          <label style={labelStyle} htmlFor="tidy-rule">New rule</label>
          <textarea id="tidy-rule" value={rule} onChange={(e) => setRule(e.target.value)} rows={3}
            style={{ ...fieldStyle, resize: "vertical", lineHeight: 1.65 }} />
          <div style={{ marginTop: 6, fontSize: 12, color: ruleFits(rule) || !rule.trim() ? "var(--fg-subtle)" : "var(--danger)" }}>
            One short line per rule, up to five lines and 600 characters.
          </div>
        </div>
      )}

      {isMerge && (
        <>
          <div style={{ marginBottom: 18 }}>
            <label style={labelStyle} htmlFor="tidy-title">Title</label>
            <input id="tidy-title" value={title} onChange={(e) => setTitle(e.target.value)} style={fieldStyle} />
          </div>
          <div style={{ marginBottom: 18 }}>
            <label style={labelStyle} htmlFor="tidy-notes">Merged note</label>
            <textarea id="tidy-notes" value={merged} onChange={(e) => setMerged(e.target.value)} rows={6}
              style={{ ...fieldStyle, minHeight: 130, resize: "vertical", lineHeight: 1.65 }} />
          </div>
        </>
      )}
    </div>
  );
}

type TidyChoice = { provider: string; model: string };
const TIDY_CHOICE_KEY = "klide.memory.tidyModel";
function readTidyChoice(): TidyChoice | null {
  try {
    const raw = JSON.parse(localStorage.getItem(TIDY_CHOICE_KEY) ?? "null");
    return raw && typeof raw.provider === "string" && typeof raw.model === "string" ? raw : null;
  } catch { return null; }
}

/** The catalog groups Tidy offers — the rows the old pair control listed:
 *  no Automatic (Tidy is one plain call, not a routed run), no Custom CLIs
 *  or Self-hosted endpoints. */
const TIDY_GROUP_KEYS: readonly ProviderMenuGroupKey[] = ["local", "subscription", "hosted"];

/** Tidy's setup: which model reads the notes, and the button that starts it.
 *  Laid out like the suggestion pages it leads to. The provider picker is the
 *  one shared provider menu (`useProviderMenu` + `providerMenuOptions`), so a
 *  row that can't run yet reads as quieted here too, and a hosted provider
 *  with no key leads out to Settings › API keys. */
function TidySetup({ choice, onChoose, running, disabled, ran, onStart, onOpenKeySettings, portalContainer }: {
  choice: TidyChoice | null; onChoose: (next: TidyChoice) => void;
  running: boolean; disabled: boolean; ran: boolean; onStart: () => void;
  onOpenKeySettings?: () => void;
  portalContainer?: HTMLElement | null;
}) {
  const ready = !!choice?.provider && choice.model.trim().length > 0;
  const provider = choice?.provider ?? "";
  // Facts are probed while this setup is mounted and re-probed each time the
  // menu opens, so a key added in Settings stops reading as missing.
  const providerMenuState = useProviderMenu("tidy");
  const groups = providerMenuState.groups.filter((g) => TIDY_GROUP_KEYS.includes(g.key));
  const actions: ProviderRowActions = onOpenKeySettings ? { openKeySettings: onOpenKeySettings } : {};
  // Real model list for the chosen provider (installed Ollama/MLX models, or
  // a hosted catalog), fetched the same way the AI panel does.
  const [models, setModels] = useState<string[]>([]);
  useEffect(() => {
    let alive = true;
    if (!provider) {
      setModels([]);
      return;
    }
    listProviderModels(provider)
      .then((list) => alive && setModels(list))
      .catch(() => alive && setModels([]));
    return () => { alive = false; };
  }, [provider]);
  return (
    <div style={{ padding: "32px 36px", maxWidth: 720 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <h2 style={{ flex: 1, minWidth: 0, margin: 0, fontSize: 19, fontWeight: 600, color: "var(--fg-strong)", letterSpacing: "-0.014em" }}>
          Tidy up
        </h2>
        <button onClick={onStart} disabled={!ready || running || disabled} className={ready ? "klide-button klide-button-primary" : "klide-button klide-button-secondary"} style={{ minHeight: 30, padding: "0 14px" }}>
          {running ? "Tidying…" : ran ? "Run again" : "Start"}
        </button>
      </div>
      <p style={{ margin: "10px 0 0", fontSize: 12, color: "var(--fg-subtle)", lineHeight: 1.55 }}>
        Suggests merging notes that say the same thing and retiring ones that are out of date. Nothing changes until you apply a suggestion.
      </p>
      <section style={{ marginTop: 24 }}>
        <SectionLabel>Model</SectionLabel>
        <div style={{ marginTop: 10, pointerEvents: running || disabled ? "none" : undefined, opacity: running || disabled ? 0.6 : undefined }}>
          <div className="klide-settings-model-pair" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <InlineMenu
              label="Tidy provider"
              display={provider ? providerName(provider as ProviderId) : "Choose a provider"}
              options={providerMenuOptions(groups, actions)}
              selected={provider}
              onSelect={(value) => {
                const next = String(value ?? "");
                if (next) onChoose({ provider: next, model: defaultModelForProvider(next as ProviderId) });
              }}
              onOpen={providerMenuState.refresh}
              width={280}
              portalContainer={portalContainer}
            />
            {provider && (
              <div className="klide-settings-model-choice">
                <span aria-hidden="true"><ProviderLogo id={provider as ProviderId} size={16} /></span>
                <ModelPicker
                  provider={provider as ProviderId}
                  model={choice?.model ?? ""}
                  availableModels={models}
                  direction="down"
                  fluid
                  portalContainer={portalContainer}
                  onChange={(m) => onChoose({ provider, model: m })}
                />
              </div>
            )}
          </div>
        </div>
        <p style={{ margin: "10px 0 0", fontSize: 11.5, color: "var(--fg-dim)", lineHeight: 1.5 }}>
          Your notes are sent to this model. A local one keeps them on this Mac.
        </p>
      </section>
    </div>
  );
}

function EmptyDetail({ view }: { view: View }) {
  return (
    <div style={{ height: "100%", display: "grid", placeItems: "center", color: "var(--fg-subtle)", textAlign: "center", padding: 40 }}>
      <div style={{ maxWidth: 320 }}>
        <div style={{ width: 44, height: 44, borderRadius: "var(--radius-md)", background: "var(--bg-elevated)", border: "1px solid var(--border)", display: "grid", placeItems: "center", margin: "0 auto 14px", color: "var(--fg-subtle)" }}>
          {view === "saved" ? <NavSavedIcon /> : view === "tidy" ? <SparkleIcon size={15} /> : <NavReviewIcon />}
        </div>
        <div style={{ color: "var(--fg-strong)", marginBottom: 6, fontSize: 14, fontWeight: 600 }}>
          {view === "saved" ? "No memory selected" : view === "tidy" ? "Tidy up" : "Nothing to review"}
        </div>
        <div style={{ fontSize: 12.5, lineHeight: 1.55, color: "var(--fg-subtle)" }}>
          {view === "saved"
            ? "Pick a note from the list to read what Kit remembers about this project."
            : view === "tidy"
              ? "Suggests merging notes that say the same thing and retiring ones that are out of date. Nothing changes until you apply a suggestion."
              : "When Kit finds a lasting lesson in a run, it waits here for you to keep or dismiss."}
        </div>
      </div>
    </div>
  );
}
