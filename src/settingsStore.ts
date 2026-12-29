// The persistent settings store — one home for every durable preference.
//
// Each setting is declared ONCE in the SETTINGS catalog below (storage key,
// default, optional normalize), and any component reads/writes it through
// `useSetting(SETTINGS.x)`. Subscribers on the same setting stay in sync
// across components without prop threading — App.tsx no longer brokers a
// value/onChange pair per setting down to the Settings panel.
//
// Storage formats match what App.tsx historically wrote, so existing
// localStorage values keep working: strings raw ("delay", theme ids, model
// ids), booleans as "true"/"false", numbers as their decimal string, and
// objects/arrays as JSON.

import { useCallback, useSyncExternalStore } from "react";
import { MAIN_DARK_THEME, MAIN_THEME, normalizeThemeId, type ThemeId } from "./theme";
import { providerDefaultModel } from "./agent/providerCatalog";
import { normalizeNativePermissions } from "./agent/nativePermissions";
import { DEFAULT_SCENE, isWelcomeScene, type WelcomeScene } from "./components/brandScenes";

export type HarnessSettings = {
  chatPrompt?: string;
  planPrompt?: string;
  goalPrompt?: string;
  toolOverrides?: Record<string, boolean>;
  /** Per-model context window (num_ctx) override for local models. Absent →
   *  use the model's detected trained window. Keyed by model id. */
  contextWindows?: Record<string, number>;
  /** Per-model reply budget (num_predict) for local models. Absent → provider default. */
  effortBudgets?: Record<string, number>;
  /** Per-model thinking/reflection level for models that advertise thinking. */
  reflectionLevels?: Record<string, string>;
  /** Max read-only tool calls to run concurrently within a turn (1 = off). */
  maxParallelTools?: number;
  /** Advisor strategy: which provider/model answers a `consult_advisor` call.
   *  The executor (the run's own model, typically small/local) escalates a hard
   *  decision for a second opinion. Absent → the cost-conscious advisor
   *  default (GPT-5.6 Luna via OpenRouter). See src/agent/advisor.ts. */
  advisorProvider?: string;
  advisorModel?: string;
  /** Eyes for a blind model: which provider/model describes a photo when the
   *  run's own model cannot see images. Absent → automatic (an installed local
   *  vision model first, then a hosted one behind a key). See
   *  src/components/ai/sight.ts and Rust `agent::sight`. */
  eyesProvider?: string;
  eyesModel?: string;
  /** Name a conversation on its first turn, the way OpenCode names its
   *  sessions: one light call beside the turn, the rail rewrites the row.
   *  Absent → on. The pair is a pin for who names it; absent → automatic
   *  (the thread's own Provider at its light rung, a local thread's own
   *  model). See src/components/ai/conversationNaming.ts and Rust
   *  `agent::naming`. */
  nameConversations?: boolean;
  namingProvider?: string;
  namingModel?: string;
  /** Max tool turns per run before handing back to the user. Absent → harness
   *  default (50). A runaway-loop guard; raise it for big multi-file / multi-
   *  agent tasks. The conversation can always be continued past the cap. */
  maxTurns?: number;
  /** Seconds a run_command may run before it's killed. Absent → 180. Raise it
   *  for slow builds; a hang guard, not a task limit. */
  commandTimeoutSecs?: number;
  /** USD ceiling on one run's model spend. Absent → no cap. Also the starting
   *  value for a new schedule. Local and subscription models are unpriced. */
  runCostCapUsd?: number;
  /** Optional command to run after accepted edits/creates. Empty/absent means off. */
  testAfterEditCommand?: string;
  /** OLLAMA_NUM_PARALLEL for Klide-launched Ollama servers (concurrent
   *  request slots). Absent → Ollama's own default. */
  serverConcurrency?: number;
  /** When a Klide agent run settles with status "done", automatically write
   *  a project-memory note from the conversation. Default ON (undefined /
   *  missing field is treated as true). Off silences the auto-save — the
   *  manual Summarize header action still works. */
  autoMemoryOnRunDone?: boolean;
};

/** Settings-panel section ids. Declared here (not in the component) so each
 *  SettingDef can name where it lives without the store importing UI code;
 *  the panel's own SectionId aliases this type. */
export type SettingsSectionId =
  | "general"
  | "appearance"
  | "layout"
  | "ai"
  | "local-ai"
  | "api"
  | "machines"
  | "phone"
  | "connectors"
  | "subscription"
  | "editor"
  | "terminal"
  | "stats"
  | "storage";

/** One row in the Settings "Look for a setting" search index: the visible
 *  label, the section the row jumps to, and the words a user is likely to
 *  type (synonyms included) rather than the exact label. */
export type SettingSearchEntry = {
  label: string;
  section: SettingsSectionId;
  keywords: string;
};

export type SettingDef<T> = {
  key: string;
  fallback: () => T;
  /** Applied on every read — clamps/validates whatever storage held. */
  normalize?: (value: T) => T;
  /** How this setting surfaces in the Settings search box. One setting can
   *  surface several rows (harnessSettings bundles many knobs), and several
   *  settings can share one row (the derived index dedupes by label+section).
   *  Settings without `search` are reachable only by browsing sections. */
  search?: SettingSearchEntry | SettingSearchEntry[];
};

// localStorage is absent under vitest's node environment; fall back to a
// process-lifetime map so the pure layer stays testable.
const memoryStore = new Map<string, string>();

function readRaw(key: string): string | null {
  try {
    if (typeof localStorage !== "undefined") return localStorage.getItem(key);
  } catch {
    // fall through to the memory store
  }
  return memoryStore.get(key) ?? null;
}

function writeRaw(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, value);
      return;
    }
  } catch {
    // fall through to the memory store
  }
  memoryStore.set(key, value);
}

/** Raw string → typed value, driven by the fallback's type. Booleans accept
 *  only "true"/"false" (anything else → fallback), numbers reject NaN, and
 *  object-shaped settings JSON-parse with the fallback as the safety net. */
export function decodeSetting<T>(raw: string | null, fallback: T): T {
  if (raw === null) return fallback;
  switch (typeof fallback) {
    case "string":
      return raw as unknown as T;
    case "boolean":
      return (raw === "true" ? true : raw === "false" ? false : fallback) as T;
    case "number": {
      const n = Number(raw);
      return (Number.isFinite(n) ? n : fallback) as T;
    }
    default:
      try {
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
  }
}

export function encodeSetting(value: unknown): string {
  switch (typeof value) {
    case "string":
      return value;
    case "boolean":
    case "number":
      return String(value);
    default:
      return JSON.stringify(value);
  }
}

const cache = new Map<string, unknown>();
const subscribers = new Map<string, Set<() => void>>();

export function getSetting<T>(def: SettingDef<T>): T {
  if (cache.has(def.key)) return cache.get(def.key) as T;
  let value = decodeSetting(readRaw(def.key), def.fallback());
  if (def.normalize) value = def.normalize(value);
  cache.set(def.key, value);
  return value;
}

export function setSetting<T>(def: SettingDef<T>, value: T): void {
  const next = def.normalize ? def.normalize(value) : value;
  cache.set(def.key, next);
  writeRaw(def.key, encodeSetting(next));
  subscribers.get(def.key)?.forEach((cb) => cb());
}

export function subscribeSetting(key: string, cb: () => void): () => void {
  let set = subscribers.get(key);
  if (!set) {
    set = new Set();
    subscribers.set(key, set);
  }
  set.add(cb);
  return () => {
    set.delete(cb);
  };
}

/** React binding: `const [value, setValue] = useSetting(SETTINGS.theme)`.
 *  Every component on the same setting re-renders when any of them writes. */
export function useSetting<T>(
  def: SettingDef<T>
): [T, (next: T | ((prev: T) => T)) => void] {
  const value = useSyncExternalStore(
    useCallback((cb) => subscribeSetting(def.key, cb), [def.key]),
    () => getSetting(def)
  );
  const set = useCallback(
    (next: T | ((prev: T) => T)) => {
      const resolved =
        typeof next === "function" ? (next as (prev: T) => T)(getSetting(def)) : next;
      setSetting(def, resolved);
    },
    // A def is a module-level constant; keying on it keeps the linter honest.
    [def]
  );
  return [value, set];
}

/** Test hook: drop cached values so a fresh read hits storage again. */
export function resetSettingsCacheForTests(): void {
  cache.clear();
  memoryStore.clear();
}

const clamp = (min: number, max: number) => (n: number) => Math.min(max, Math.max(min, n));

// ── The catalog ──────────────────────────────────────────────────────────
// Keys are the historical localStorage names — do not rename without a
// migration. Defaults + validation live here and nowhere else.

// Two settings share the "Files & tabs" row; the auto-theme trio shares the
// "Automatic light/dark theme" row. Shared rows are declared once so the
// dedupe in settingsSearchIndex sees identical entries.
const FILES_AND_TABS_SEARCH: SettingSearchEntry = {
  label: "Files & tabs",
  section: "general",
  keywords: "hidden files dotfiles confirm close unsaved tabs",
};
const AUTO_THEME_SEARCH: SettingSearchEntry = {
  label: "Automatic light/dark theme",
  section: "appearance",
  keywords: "auto theme system light dark switch",
};

export const SETTINGS = {
  theme: {
    key: "klide-theme",
    fallback: () => normalizeThemeId(null),
    normalize: (v: ThemeId) => normalizeThemeId(v),
    search: {
      label: "Theme",
      section: "appearance",
      keywords: "theme dark light color colour palette appearance",
    },
  } as SettingDef<ThemeId>,
  /** Default ON for first-run users so Klide matches their OS theme out of
   *  the box. Users can disable the toggle in Settings → Appearance. */
  autoTheme: {
    key: "klide-auto-theme",
    fallback: () => true,
    search: AUTO_THEME_SEARCH,
  } as SettingDef<boolean>,
  lightTheme: {
    key: "klide-light-theme",
    fallback: () => MAIN_THEME,
    normalize: (v: ThemeId) => normalizeThemeId(v),
    search: AUTO_THEME_SEARCH,
  } as SettingDef<ThemeId>,
  darkTheme: {
    key: "klide-dark-theme",
    fallback: () => MAIN_DARK_THEME,
    normalize: (v: ThemeId) => normalizeThemeId(v),
    search: AUTO_THEME_SEARCH,
  } as SettingDef<ThemeId>,
  /** Your profile picture beside your own turns in a conversation. On by
   *  default: a thread reads as two participants talking. Off drops the mark
   *  and its gutter, and the bubbles keep the right edge to themselves. */
  showAskerAvatar: {
    key: "klide-conversation-avatar",
    fallback: () => true,
    search: {
      label: "Profile picture in conversations",
      section: "appearance",
      keywords: "avatar profile picture photo conversation message mark chat me",
    },
  } as SettingDef<boolean>,
  /** A long paste into a composer stages as a "Pasted text" file card
   *  instead of landing in the draft (`pastedTextAttachment`). Off → every
   *  paste is typing. */
  pasteLongTextAsFile: {
    key: "klide.pasteLongTextAsFile",
    fallback: () => true,
    search: {
      label: "Paste long text as a file",
      section: "appearance",
      keywords: "paste pasted long text clipboard attachment file card composer log",
    },
  } as SettingDef<boolean>,
  /** The picture beside Welcome: one kept, or all of them in a new order each launch. */
  welcomeScene: {
    key: "klide-welcome-scene",
    fallback: () => DEFAULT_SCENE,
    normalize: (v) => (isWelcomeScene(v) ? v : DEFAULT_SCENE),
    search: {
      label: "Welcome picture",
      section: "appearance",
      keywords: "welcome picture photo image scene background shuffle stones water river sea beach garden forest clouds night stars comet moon planet space",
    },
  } as SettingDef<WelcomeScene>,
  restoreLastProject: {
    key: "klide-restore-project",
    fallback: () => false,
    search: {
      label: "Startup",
      section: "general",
      keywords: "startup launch reopen restore last project welcome",
    },
  } as SettingDef<boolean>,
  uiSounds: {
    key: "klide-ui-sounds",
    fallback: () => true,
    search: {
      label: "Sounds",
      section: "general",
      keywords: "sound sounds audio click tap mute noise feedback",
    },
  } as SettingDef<boolean>,
  agentSounds: {
    key: "klide-agent-sounds",
    fallback: () => true,
    search: { label: "Agent notifications", section: "general", keywords: "sound audio approval attention completion failure mute" },
  } as SettingDef<boolean>,
  soundVolume: {
    key: "klide-sound-volume",
    fallback: () => 100,
    normalize: clamp(0, 100),
    search: { label: "Sound volume", section: "general", keywords: "sound audio volume mute" },
  } as SettingDef<number>,
  autoSaveMode: {
    key: "klide-autosave",
    fallback: () => "off" as "off" | "delay" | "blur",
    normalize: (v) => (v === "delay" || v === "blur" ? v : "off"),
    search: {
      label: "Auto-save",
      section: "general",
      keywords: "autosave auto save delay focus blur dirty unsaved",
    },
  } as SettingDef<"off" | "delay" | "blur">,
  /** Which workbench a file opens in when it is opened from a full view
   *  (Git Review's diff cards): the classic IDE layout or free mode. */
  openFilesIn: {
    key: "klide-open-files-in",
    fallback: () => "anchored" as "anchored" | "free",
    normalize: (v) => (v === "free" ? "free" : "anchored"),
    search: {
      label: "Open files in",
      section: "general",
      keywords: "open file editor git review diff layout free floating classic ide anchored workbench",
    },
  } as SettingDef<"anchored" | "free">,
  showHiddenFiles: {
    key: "klide-show-hidden",
    fallback: () => true,
    search: FILES_AND_TABS_SEARCH,
  } as SettingDef<boolean>,
  confirmCloseDirty: {
    key: "klide-confirm-close",
    fallback: () => true,
    search: FILES_AND_TABS_SEARCH,
  } as SettingDef<boolean>,
  editorFontSize: {
    key: "klide-editor-font-size",
    fallback: () => 13,
    normalize: clamp(11, 20),
    search: {
      label: "Editor font size",
      section: "editor",
      keywords: "editor font size text monaco",
    },
  } as SettingDef<number>,
  editorLineNumbers: {
    key: "klide-editor-line-numbers",
    fallback: () => true,
    search: {
      label: "Line numbers",
      section: "editor",
      keywords: "editor line numbers gutter",
    },
  } as SettingDef<boolean>,
  editorWordWrap: {
    key: "klide-editor-word-wrap",
    fallback: () => false,
    search: {
      label: "Word wrap",
      section: "editor",
      keywords: "editor word wrap soft",
    },
  } as SettingDef<boolean>,
  editorMinimap: {
    key: "klide-editor-minimap",
    fallback: () => false,
    search: {
      label: "Minimap",
      section: "editor",
      keywords: "editor minimap overview",
    },
  } as SettingDef<boolean>,
  shareEditorContext: {
    key: "klide-editor-share-context",
    fallback: () => true,
    search: {
      label: "Share with chat",
      section: "editor",
      keywords: "editor chat context open file selection selected lines privacy",
    },
  } as SettingDef<boolean>,
  codeIntelligence: {
    key: "klide-editor-code-intelligence",
    fallback: () => true,
    search: {
      label: "Code intelligence",
      section: "editor",
      keywords: "editor language server lsp typescript rust rust-analyzer errors hover definition references autocomplete",
    },
  } as SettingDef<boolean>,
  /** The whole interface's size, in percent. Set from the View menu (⌘=, ⌘−,
   *  ⌘0), so it carries no Settings row. */
  appZoom: {
    key: "klide-app-zoom",
    fallback: () => 95,
    normalize: clamp(70, 150),
  } as SettingDef<number>,
  /** The sidebar's width, in px. Direct manipulation only — you set it by
   *  dragging the rail's inner edge, so it carries no Settings row and no
   *  search entry. The bounds are the same ones the drag clamps to. */
  railWidth: {
    key: "klide-rail-width",
    fallback: () => 252,
    normalize: clamp(200, 460),
  } as SettingDef<number>,
  /** Whether the sidebar is folded away. Written by the same drag (past the
   *  fold threshold) and by ⌘B; persisted so the shell reopens the way you
   *  left it. */
  railCollapsed: {
    key: "klide-rail-collapsed",
    fallback: () => false,
  } as SettingDef<boolean>,
  /** How the sidebar lays out this folder's conversations: in sections
   *  (Needs you, Pinned, Recent) or grouped by the agent each began on. Set
   *  from the rail's own switch, so it carries no Settings row. */
  railConversationView: {
    key: "klide-rail-conversation-view",
    fallback: () => "sections",
    normalize: (value: unknown) =>
      value === "agent" || value === "projects" ? value : "sections",
  } as SettingDef<"sections" | "agent" | "projects">,
  /** How Focus is drawn. `classic`: the sidebar's folder card picks one
   *  project and the canvas shows its conversation. `workspace`: every open
   *  project sits in a strip across the top, its conversations grouped under
   *  it, and the canvas is a card the current one joins. Same conversations,
   *  same panels — only the chrome changes, so the switch can morph. */
  focusStyle: {
    key: "klide-focus-style",
    fallback: () => "classic",
    normalize: (value: unknown) => (value === "workspace" ? "workspace" : "classic"),
  } as SettingDef<"classic" | "workspace">,
  /** How wide the app preview is, in px, once its edge was dragged. 0 follows
   *  the window. One width for every conversation, like any other panel. */
  previewWidth: {
    key: "klide.previewWidth",
    fallback: () => 0,
    normalize: (value: unknown) => (typeof value === "number" && value >= 320 ? Math.round(value) : 0),
  } as SettingDef<number>,
  /** The projects open in the Workspace strip, in strip order. The open
   *  project always joins it (App.tsx); closing a group removes it here and
   *  nowhere else — recents and history are untouched. */
  workspaceProjects: {
    key: "klide-workspace-projects",
    fallback: () => [] as string[],
    normalize: (value: unknown) =>
      Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [],
  } as SettingDef<string[]>,
  aiModel: {
    key: "klide-ai-model",
    // Legacy fallback chain: the pre-rename Ollama-only key, then the Ollama
    // row's default model from the Rust registry.
    fallback: () => readRaw("klide-ollama-model") || providerDefaultModel("ollama") || "",
    search: {
      label: "AI model",
      section: "ai",
      keywords: "ai model assistant provider default",
    },
  } as SettingDef<string>,
  nativePermissions: {
    key: "klide.nativePermissions",
    fallback: () => ({}),
    normalize: normalizeNativePermissions,
  } as SettingDef<Record<string, string>>,
  /** Global default for "require diff review" (auto-accept off). Each AI
   *  panel keeps its own in-memory override on top of this. */
  requireDiffReview: {
    key: "klide-confirm-agent-edits",
    fallback: () => true,
    search: {
      label: "Diff review before edits",
      section: "ai",
      keywords: "diff review approve confirm edits write apply",
    },
  } as SettingDef<boolean>,
  stopAfterRejection: {
    key: "klide.stopAfterRejection",
    fallback: () => false,
    search: {
      label: "Stop after rejection",
      section: "ai",
      keywords: "stop reject rejection halt edits",
    },
  } as SettingDef<boolean>,
  harnessSettings: {
    key: "klide.harnessSettings",
    fallback: () => ({}) as HarnessSettings,
    // One stored object, many knobs — each surfaces as its own search row.
    search: [
      { label: "System prompts", section: "ai", keywords: "prompt system chat plan goal instructions" },
      { label: "Tool overrides", section: "ai", keywords: "tools tool enable disable allow override" },
      { label: "Context window", section: "ai", keywords: "context window tokens length size" },
      { label: "Effort & reflection", section: "ai", keywords: "effort budget reflection thinking reasoning" },
      { label: "Max parallel tools", section: "ai", keywords: "parallel tools concurrency simultaneous" },
      { label: "Max turns", section: "ai", keywords: "max turns loop limit iterations" },
      { label: "Command timeout", section: "ai", keywords: "command timeout shell run seconds" },
      { label: "Spending cap", section: "ai", keywords: "spending cap cost budget limit dollars money usd" },
      { label: "Sandbox unreviewed commands", section: "ai", keywords: "sandbox full auto contain shell command write disk security" },
      { label: "Network in sandboxed commands", section: "ai", keywords: "sandbox network internet offline install push download full auto" },
      { label: "Test after edit", section: "ai", keywords: "test verify after edit syntax check command" },
      { label: "Auto-draft memory on run done", section: "ai", keywords: "memory draft auto note handoff summarize pending review" },
      { label: "Eyes model (OCR)", section: "ai", keywords: "eyes ocr vision image photo screenshot read text describe blind model" },
    ],
  } as SettingDef<HarnessSettings>,
} as const;

/** The store-backed slice of the Settings search index, derived from the
 *  catalog so it cannot drift from what actually exists. Rows shared by
 *  several settings are deduped by label+section; the panel appends its own
 *  hand list for things that are not persisted settings (panel toggles,
 *  whole panes) and owns ordering. */
export function settingsSearchIndex(): SettingSearchEntry[] {
  const rows: SettingSearchEntry[] = [];
  const seen = new Set<string>();
  for (const def of Object.values(SETTINGS) as SettingDef<unknown>[]) {
    if (!def.search) continue;
    for (const entry of Array.isArray(def.search) ? def.search : [def.search]) {
      const id = `${entry.section}::${entry.label}`;
      if (seen.has(id)) continue;
      seen.add(id);
      rows.push(entry);
    }
  }
  return rows;
}
