import { useEffect, useRef, useState } from "react";
import type { ProviderId } from "../agent/types";
import { isProviderId } from "../agent/providers";
import {
  defaultLayout as defaultPanelLayout,
  loadLayout as loadPanelLayout,
  saveLayout as savePanelLayout,
  clearLayout as clearPanelLayout,
  clampRect,
  scaleLayout,
  PANEL_CONSTRAINTS,
  type Layout as PanelLayout,
  type PanelRect,
  type PanelId as PanelLayoutId,
  type StoredAiPanel,
} from "../panelLayout";
import { Z } from "../zLayers";

// One AI panel in the workbench: its id, its rect, and which provider/model
// it was opened with. The rect is the source of truth that gets persisted
// into `PanelLayout.ai`.
export type AiPanelInstance = {
  id: string;
  rect: PanelRect;
  provider?: ProviderId;
  model?: string;
  // Per-panel workspace override — the path of a git worktree this panel's
  // runs are pinned to, so a delegate/Klide run works on an isolated branch
  // instead of the main checkout. Session-only (deliberately not persisted:
  // a reload shouldn't resurrect a panel pointing at a since-removed
  // worktree). When unset, the panel uses the app's global workspaceRoot.
  cwd?: string;
};

function newAiPanelId(): string {
  return `ai-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function storedAiProvider(id: string | undefined): ProviderId | undefined {
  return id && isProviderId(id) ? id : undefined;
}

/**
 * Reconcile the stored AI-panel list with the live one. Called on every
 * resync — layout hydrate, window-resize re-clamp, project switch.
 *
 * Rect comes from storage (that's what a resync is for). Everything a *live*
 * panel owns — provider, model, worktree pin — is carried forward from memory,
 * because the stored entry is a snapshot of some earlier moment: a panel you
 * just moved to a self-hosted endpoint would otherwise revert to whatever pair
 * was last written (`openrouter` + `deepseek/deepseek-v4-flash`) on the next
 * resize, and with the provider now a live AiPanel prop that reversion lands
 * inside the running conversation. Storage seeds only a panel with no live
 * value yet — the first hydrate after launch.
 */
export function mergeAiPanels(
  stored: StoredAiPanel[] | undefined,
  previous: AiPanelInstance[],
  fallbackRect: PanelRect,
): AiPanelInstance[] {
  const source = stored && stored.length > 0 ? stored : [{ id: "ai-main", rect: fallbackRect }];
  return source.map((entry, idx) => {
    const prev = previous.find((p) => p.id === entry.id);
    return {
      id: entry.id ?? (idx === 0 ? "ai-main" : newAiPanelId()),
      rect: entry.rect,
      provider: prev?.provider ?? storedAiProvider(entry.provider),
      model: prev?.model ?? entry.model,
      // `cwd` (worktree pin) lives only in memory — StoredAiPanel never
      // carries it — so a resync must carry it forward from the previous
      // in-memory panel, or the panel would silently revert to the global
      // workspace mid-session and an agent could start writing to the main
      // checkout.
      cwd: prev?.cwd,
    };
  });
}

/**
 * A layout may only be written back for the workspace it was *hydrated from*.
 *
 * The in-memory `panelLayout` starts as `{}` and only becomes the real layout
 * once the hydrate effect has loaded it — which needs a measured workbench.
 * Focus mode never mounts the workbench (no `workbenchRef`, so `workbenchSize`
 * stays 0×0), so a session that boots straight into Focus has an *empty*
 * layout while its saved layout sits untouched on disk. Focus still renders a
 * real AI panel, and AiPanel reports its restored provider/model to the host on
 * mount — which routes through `setAiPanelProvider`/`setAiPanelModel` and turns
 * that empty layout into `{ ai: [ai-main] }`. Without this guard that
 * half-formed layout is non-empty, so it gets persisted over the saved one:
 * every other AI panel rect plus explorer/terminal/`anchored` is destroyed, and
 * leaving Focus hydrates the wreckage — one panel left, free mode, panels gone.
 *
 * Same shape on a project switch: `workspaceRoot` changes a render before the
 * new root hydrates, so an unguarded write would stamp the previous project's
 * layout onto the new project's key.
 */
export function canPersistLayout(
  workspaceRoot: string | null,
  hydratedRoot: string | null,
  layout: PanelLayout
): boolean {
  if (!workspaceRoot) return false;
  if (Object.keys(layout).length === 0) return false;
  return hydratedRoot === workspaceRoot;
}

/**
 * Owns the workbench's panel geometry: the measured workbench size, the
 * persisted `PanelLayout` for the current workspace, the live AI-panel list,
 * and the z-stack focus. Every rect mutation routes through here and is
 * clamped to the workbench, so a panel-rect bug has exactly one home.
 *
 * The host passes the current `workspaceRoot` (which layout to load/persist)
 * and `hostKey` — an opaque identity for the DOM node currently hosting the
 * workbench (the Surface module computes it). When it changes the host node
 * has been swapped out, so the ResizeObserver must re-attach. This module
 * doesn't know or care *which* screen the app is on — only that the node it
 * measures may be a different one now.
 */
export function usePanelLayout(opts: {
  workspaceRoot: string | null;
  /** Re-measure signal: changes whenever the workbench host node swaps
   *  (surface/overlay change). See `surfaceHostKey` in useSurface.ts. */
  hostKey: string;
}) {
  const { workspaceRoot, hostKey } = opts;

  const workbenchRef = useRef<HTMLDivElement | null>(null);
  const [workbenchSize, setWorkbenchSize] = useState({ w: 0, h: 0 });
  const [panelLayout, setPanelLayout] = useState<PanelLayout>(() => ({}));
  const [layoutHydratedRoot, setLayoutHydratedRoot] = useState<string | null>(null);
  const [aiPanels, setAiPanels] = useState<AiPanelInstance[]>(() => [
    { id: "ai-main", rect: { x: 0, y: 0, w: 360, h: 360 } },
  ]);
  // Bring-to-front z-index. Bumped when the user clicks a panel.
  const [zCounter, setZCounter] = useState(10);
  const [focusedPanel, setFocusedPanel] = useState<string | null>(null);
  // Per-panel stacking order. Each panel keeps the z it last earned on focus,
  // so bringing one panel forward never reshuffles the others.
  const [zMap, setZMap] = useState<Record<string, number>>({});

  // Measure the workbench container so we can build a default layout on
  // first paint, and re-clamp every panel rect when the window resizes.
  useEffect(() => {
    const el = workbenchRef.current;
    if (!el) return;
    // A 0×0 measurement is never a real workbench — it's the observer firing
    // for a node that just got detached (focus-mode swap) or display:none'd
    // (overlay views). Committing it would make every subsequent clampRect
    // collapse panels to 1×1 at the origin and persist the wreckage, so keep
    // the last real size instead.
    const commit = (w: number, h: number) => {
      const next = { w: Math.round(w), h: Math.round(h) };
      if (next.w === 0 || next.h === 0) return;
      setWorkbenchSize((prev) =>
        prev.w === next.w && prev.h === next.h ? prev : next
      );
    };
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      commit(entry.contentRect.width, entry.contentRect.height);
    });
    ro.observe(el);
    const rect = el.getBoundingClientRect();
    commit(rect.width, rect.height);
    return () => ro.disconnect();
    // `workbenchRef` is attached to a *different* DOM node per mode:
    // AnchoredWorkbench's root (anchored), the free-mode div (free), or
    // nothing (grid, focus). When the host node swaps, the old observer is
    // left watching a detached node and `workbenchSize` goes stale — floating
    // panels then mis-clamp on interaction and the explorer won't open.
    // Re-run on every dimension that swaps the host so we always observe
    // the live node: `hostKey` covers surface/overlay changes, `anchored`
    // the anchored↔free swap. (A `view` change happened to mask this —
    // that's why a Mission Control round-trip "fixed" it.)
  }, [hostKey, workspaceRoot, panelLayout.anchored]);

  function fallbackAiRect(): PanelRect {
    const w = Math.min(360, Math.max(1, workbenchSize.w));
    const h = workbenchSize.h;
    return clampRect(
      { x: Math.max(0, workbenchSize.w - w), y: 0, w, h },
      workbenchSize.w,
      workbenchSize.h,
      PANEL_CONSTRAINTS.ai
    );
  }

  function aiPanelsFromRects(
    stored: StoredAiPanel[] | undefined,
    previous: AiPanelInstance[]
  ): AiPanelInstance[] {
    return mergeAiPanels(stored, previous, fallbackAiRect());
  }

  function syncAiPanelsFromRects(stored: StoredAiPanel[] | undefined) {
    setAiPanels((previous) => {
      const next = aiPanelsFromRects(stored, previous);
      if (
        previous.length === next.length &&
        previous.every((panel, idx) => {
          const other = next[idx];
          return (
            panel.id === other.id &&
            panel.provider === other.provider &&
            panel.model === other.model &&
            panel.rect.x === other.rect.x &&
            panel.rect.y === other.rect.y &&
            panel.rect.w === other.rect.w &&
            panel.rect.h === other.rect.h
          );
        })
      ) {
        return previous;
      }
      return next;
    });
  }

  // Project an in-memory AI panel list back onto a StoredAiPanel array.
  // Preserves every panel's id+rect+provider+model so subsequent hydration
  // is a no-op rather than a destructive rebuild.
  function projectAiPanelsToRects(panels: AiPanelInstance[]): StoredAiPanel[] {
    return panels.map((p) => ({ id: p.id, rect: p.rect, provider: p.provider, model: p.model }));
  }

  // Load the saved layout for the current workspace (if any), otherwise
  // build a default.
  useEffect(() => {
    if (!workspaceRoot || workbenchSize.w === 0 || workbenchSize.h === 0) return;
    if (layoutHydratedRoot === workspaceRoot && Object.keys(panelLayout).length > 0) {
      return;
    }
    const saved = loadPanelLayout(workspaceRoot);
    if (saved) {
      // Re-open proportional to the current window: if the saved layout was
      // captured at a different size (bigger display, different monitor),
      // scale its rects to fit. No-op when the size matches or is unrecorded.
      const fitted = scaleLayout(saved, workbenchSize.w, workbenchSize.h);
      setPanelLayout(fitted);
      syncAiPanelsFromRects(fitted.ai);
      setLayoutHydratedRoot(workspaceRoot);
      return;
    }
    const fresh = defaultPanelLayout(workbenchSize.w, workbenchSize.h);
    setPanelLayout(fresh);
    syncAiPanelsFromRects(fresh.ai);
    savePanelLayout(workspaceRoot, fresh);
    setLayoutHydratedRoot(workspaceRoot);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceRoot, workbenchSize.w, workbenchSize.h, layoutHydratedRoot]);

  // Persist layout on change (debounced via the React batched updates).
  // Stamp the current workbench size so a later re-open at a different size
  // can scale the layout proportionally (see `scaleLayout` on hydrate).
  useEffect(() => {
    if (!canPersistLayout(workspaceRoot, layoutHydratedRoot, panelLayout)) return;
    const stamped =
      workbenchSize.w > 0 && workbenchSize.h > 0
        ? { ...panelLayout, workbenchW: workbenchSize.w, workbenchH: workbenchSize.h }
        : panelLayout;
    savePanelLayout(workspaceRoot, stamped);
  }, [panelLayout, workspaceRoot, workbenchSize.w, workbenchSize.h, layoutHydratedRoot]);

  // Keep panels proportional to the workbench as it resizes — like a native
  // macOS app, where growing the window grows the panels with it instead of
  // dumping all the new space into the editor. When the workbench size changes
  // we scale every rect by the size ratio (x & w by the width ratio, y & h by
  // the height ratio); because docked panels are positioned from the far edge
  // (AI at `w - width`, terminal at `h - height`), scaling all four keeps them
  // anchored to that edge *and* preserves their share of the window. The result
  // is then clamped so a panel never drops below its min size or overflows.
  //
  // When the effect fires for any other reason (hydrate, a manual drag), the
  // size is unchanged so we skip the rescale and only clamp — the safety net
  // that stops a stale saved layout from overflowing ("panels bigger than the
  // window").
  const prevWorkbench = useRef({ w: 0, h: 0 });
  useEffect(() => {
    if (workbenchSize.w === 0 || workbenchSize.h === 0) return;
    if (Object.keys(panelLayout).length === 0) return;

    const prev = prevWorkbench.current;
    const resized =
      prev.w > 0 && prev.h > 0 && (prev.w !== workbenchSize.w || prev.h !== workbenchSize.h);
    const sx = resized ? workbenchSize.w / prev.w : 1;
    const sy = resized ? workbenchSize.h / prev.h : 1;
    prevWorkbench.current = { w: workbenchSize.w, h: workbenchSize.h };

    // Scale (when resized) then clamp a single rect to the current workbench.
    // If a panel was docked to the right/bottom edge, keep it flush there even
    // when a max-size cap stops it from scaling the whole way — otherwise a
    // capped sidebar drifts inward and leaves a gap on a very wide window.
    const fit = (rect: PanelRect, c: (typeof PANEL_CONSTRAINTS)[keyof typeof PANEL_CONSTRAINTS]) => {
      if (!resized) return clampRect(rect, workbenchSize.w, workbenchSize.h, c);
      const rightDocked = rect.x + rect.w >= prev.w - 2;
      const bottomDocked = rect.y + rect.h >= prev.h - 2;
      const scaled = {
        x: Math.round(rect.x * sx),
        y: Math.round(rect.y * sy),
        w: Math.round(rect.w * sx),
        h: Math.round(rect.h * sy),
      };
      let out = clampRect(scaled, workbenchSize.w, workbenchSize.h, c);
      if (rightDocked) {
        out = clampRect({ ...out, x: Math.max(0, workbenchSize.w - out.w) }, workbenchSize.w, workbenchSize.h, c);
      }
      if (bottomDocked) {
        out = clampRect({ ...out, y: Math.max(0, workbenchSize.h - out.h) }, workbenchSize.w, workbenchSize.h, c);
      }
      return out;
    };

    let dirty = false;
    const next: PanelLayout = { ...panelLayout };
    for (const id of ["explorer", "git", "memory", "terminal"] as const) {
      const rect = panelLayout[id];
      if (!rect) continue;
      const fitted = fit(rect, PANEL_CONSTRAINTS[id]);
      if (
        fitted.x !== rect.x ||
        fitted.y !== rect.y ||
        fitted.w !== rect.w ||
        fitted.h !== rect.h
      ) {
        next[id] = fitted;
        dirty = true;
      }
    }
    if (panelLayout.ai) {
      const fittedAi: StoredAiPanel[] = [];
      let aiDirty = false;
      panelLayout.ai.forEach((entry) => {
        const c = fit(entry.rect, PANEL_CONSTRAINTS.ai);
        fittedAi.push({ ...entry, rect: c });
        if (
          c.x !== entry.rect.x ||
          c.y !== entry.rect.y ||
          c.w !== entry.rect.w ||
          c.h !== entry.rect.h
        ) {
          aiDirty = true;
        }
      });
      if (aiDirty) {
        next.ai = fittedAi;
        syncAiPanelsFromRects(fittedAi);
        dirty = true;
      }
    }
    if (dirty) setPanelLayout(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workbenchSize.w, workbenchSize.h, panelLayout]);

  function resetPanelLayout() {
    if (!workspaceRoot) return;
    clearPanelLayout(workspaceRoot);
    const fresh = defaultPanelLayout(workbenchSize.w, workbenchSize.h);
    setPanelLayout(fresh);
    syncAiPanelsFromRects(fresh.ai);
    savePanelLayout(workspaceRoot, fresh);
    setLayoutHydratedRoot(workspaceRoot);
  }

  function setAnchoredLayout(anchored: boolean) {
    setPanelLayout((prev) => ({ ...prev, anchored }));
  }

  function updatePanelRect(panelId: PanelLayoutId, next: PanelRect) {
    setPanelLayout((prev) => ({ ...prev, [panelId]: next }));
  }

  // Saved layouts can lack an `ai` rect (pre-panel-management saves, or a
  // layout persisted while AI was hidden). Seed one so toggling AI on
  // always has something to render.
  function ensureAiRect() {
    const panels =
      aiPanels.length > 0
        ? aiPanels
        : [{ id: "ai-main", rect: fallbackAiRect() }];
    if (aiPanels.length === 0) setAiPanels(panels);
    setPanelLayout((prev) =>
      prev.ai && prev.ai.length > 0
        ? prev
        : { ...prev, ai: projectAiPanelsToRects(panels) }
    );
  }

  function updateAiRect(id: string, next: PanelRect) {
    const rect = clampRect(next, workbenchSize.w, workbenchSize.h, PANEL_CONSTRAINTS.ai);
    setAiPanels((prev) => {
      const updated = prev.map((panel) => panel.id === id ? { ...panel, rect } : panel);
      setPanelLayout((prevLayout) => ({ ...prevLayout, ai: projectAiPanelsToRects(updated) }));
      return updated;
    });
  }

  function focusPanel(panelId: string) {
    setFocusedPanel(panelId);
    setZCounter((n) => {
      const next = n + 1;
      // Only the focused panel gets a fresh top z; the rest keep theirs. The
      // panel base keeps any focused panel above the array-index fallback used
      // for panels that haven't been focused yet (see Z.panel in zLayers).
      setZMap((m) => ({ ...m, [panelId]: Z.panel + next }));
      return next;
    });
  }

  // Append a fresh AI panel, offset from the last so the user can see both,
  // clamped inside the workbench. Returns the new panel's id. Used by both
  // "duplicate panel" and the Mission Control "open in {CLI}" handoff.
  function appendAiPanel(seed?: { provider?: ProviderId; model?: string; cwd?: string; rect?: PanelRect }): string {
    const id = newAiPanelId();
    setAiPanels((prevPanels) => {
      const last = prevPanels[prevPanels.length - 1]?.rect;
      const baseW = last?.w ?? Math.min(360, Math.max(1, workbenchSize.w));
      const baseH = last?.h ?? workbenchSize.h;
      const offset = 20;
      // An explicit seed rect wins over the cascade — used by the race
      // "watch live" handoff to split two panels across the workbench.
      const rect = clampRect(
        seed?.rect ?? {
          x: (last?.x ?? workbenchSize.w - baseW) - offset,
          y: (last?.y ?? 0) + offset,
          w: baseW,
          h: baseH,
        },
        workbenchSize.w,
        workbenchSize.h,
        PANEL_CONSTRAINTS.ai
      );
      const nextPanels = [
        ...prevPanels,
        { id, rect, provider: seed?.provider, model: seed?.model, cwd: seed?.cwd },
      ];
      setPanelLayout((prevLayout) => ({
        ...prevLayout,
        ai: projectAiPanelsToRects(nextPanels),
      }));
      return nextPanels;
    });
    // A freshly opened panel comes up on top and becomes focused.
    setZCounter((n) => { const next = n + 1; setZMap((m) => ({ ...m, [id]: Z.panel + next })); return next; });
    setFocusedPanel(id);
    return id;
  }

  function setAiPanelProvider(id: string, provider: ProviderId) {
    // Provider changes can originate outside AiPanel (notably the Focus home
    // composer). AiPanel restores from these keys on mount, so persist before
    // the host state update or the first Focus send can boot the old provider.
    try {
      localStorage.setItem(`klide.provider.${id}`, provider);
      localStorage.setItem("klide.provider", provider);
    } catch {
      /* storage unavailable — the in-memory panel state still updates */
    }
    setAiPanels((panels) => {
      // Self-heal an empty list — see setAiPanelModel.
      const seed = panels.length === 0
        ? [{ id, rect: fallbackAiRect() }]
        : panels;
      const next = seed.map((panel) => panel.id === id ? { ...panel, provider } : panel);
      setPanelLayout((prev) => ({ ...prev, ai: projectAiPanelsToRects(next) }));
      return next;
    });
  }

  function setAiPanelModel(id: string, model: string) {
    setAiPanels((panels) => {
      // If the in-memory list is empty (e.g. the persisted layout had no
      // AI panels, or a previous state mutation dropped them), seed the
      // requested id with a default rect before applying the model change.
      const seed = panels.length === 0
        ? [{ id, rect: fallbackAiRect() }]
        : panels;
      const next = seed.map((panel) => panel.id === id ? { ...panel, model } : panel);
      setPanelLayout((prev) => ({ ...prev, ai: projectAiPanelsToRects(next) }));
      return next;
    });
  }

  function setAiPanelCwd(id: string, cwd: string | undefined) {
    setAiPanels((panels) => {
      const seed = panels.length === 0
        ? [{ id, rect: fallbackAiRect() }]
        : panels;
      return seed.map((panel) => panel.id === id ? { ...panel, cwd } : panel);
    });
  }

  function closeAiPanel(id: string) {
    setAiPanels((panels) => {
      if (panels.length <= 1) return panels;
      const next = panels.filter((panel) => panel.id !== id);
      if (next.length === panels.length) return panels;
      setPanelLayout((prev) => {
        return { ...prev, ai: projectAiPanelsToRects(next) };
      });
      return next;
    });
    setZMap((m) => { if (!(id in m)) return m; const copy = { ...m }; delete copy[id]; return copy; });
  }

  return {
    workbenchRef,
    workbenchSize,
    setWorkbenchSize,
    panelLayout,
    aiPanels,
    zCounter,
    zMap,
    focusedPanel,
    updatePanelRect,
    updateAiRect,
    ensureAiRect,
    focusPanel,
    resetPanelLayout,
    setAnchoredLayout,
    appendAiPanel,
    setAiPanelProvider,
    setAiPanelModel,
    setAiPanelCwd,
    closeAiPanel,
  };
}
