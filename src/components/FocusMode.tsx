import type { Machine } from "../ipc/machines";
import { AddMachineDialog } from "./AddMachineDialog";
import { useWhereItRuns } from "./WhereItRuns";
import { composerDraftKey, useComposerDraft } from "./ai/composerDraft";
import { useMissingDelegates } from "../hooks/useMissingDelegateClis";
import { modelBlocker } from "../modelBlocker";
import { useLlamaSetupMode, isSelectedLlamaProvider, type LlamaSetupMode } from "../hooks/useLlamaSetupMode";
import { ArtifactOutputRows, ArtifactOutputSelection } from "./ai/ArtifactOutputPicker";
import { artifactPrompt, type ArtifactOutput } from "./ai/artifactOutput";
import { ConnectorsMenu, DelegateLoginModal } from "./lazySurfaces";
import { sideQuestionDirective } from "./ai/sideQuestions";
// FocusMode — Klide's chat-first workspace, blending the project/thread
// command-centre pattern with an artifact-first agent home. A quiet left rail
// groups conversations by project; the main canvas pairs a centered start /
// resume stage with a persistent bottom composer. A live conversation reuses
// the fully-wired AiPanel in its fullscreen "focus" design variant — centered
// reading column, roomier type — passed in via `renderChat`.
//
// Identity rules honoured here: bone surfaces, hairline borders, sage accent
// only, no chips/pills/status dots. Motion is choreography, not decoration:
// the rail settles from its hairline, hero elements and task cards arrive in
// short beats, the composer springs up once, and home ⇄ chat crossfades as one
// surface. All of it collapses under prefers-reduced-motion.

import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  LOCAL_MODEL_CHANGED_EVENT,
  listProviderModels,
  modelReflectionLevels as queryModelReflectionLevels,
  readModelCapabilities,
  modelSupportsTools as queryModelSupportsTools,
  modelSupportsVision as queryModelSupportsVision,
  resolveEyes,
  readLocalProviderStatus,
  readProviderContextWindow,
  readProviderKeyStatus,
  readSubscriptionStatus,
  startLocalProvider,
} from "../ipc/aiProviders";
import {
  contextCapOptions,
  contextControlLabel,
  providerHasContextWindowSetting,
} from "./ai/contextWindow";
import {
  reflectionBarLevel,
  reflectionCaption,
  reflectionLevelWithin,
  sortReflectionLevels,
  vibeThinkingLabel,
} from "../reflectionLevels";
import { Z } from "../zLayers";
import {
  AttachIcon,
  GitIcon,
  CheckIcon,
  FirstTaskIcon,
  RepositoryGuideIcon,
  RunProjectIcon,
  SendIcon,
  VibeThinkingIcon,
} from "../icons";
// The rail itself is the host's now (App.tsx renders the app's one instance);
// these two are pure helpers Focus's hero shares with it.
import { railProjectRoots, retrievableConversation } from "./WorkspaceRail";
import { useUserInfo, initialsOf } from "../hooks/useUserInfo";
import { usePortalMenu } from "../hooks/usePortalMenu";
import { useCustomProviders } from "../hooks/useCustomProviders";
import {
  CONVERSATIONS_CHANGED_EVENT,
  loadConversations,
} from "./ai/storedConversations";
import { relativeTime, isSubsequence } from "./ai/utils";
import type { Conversation } from "./ai/types";
import type { AgentAttachment as Attachment, AgentMode, ProviderId } from "../agent/types";
import type { Skill } from "../skills";
import { pastedTextAttachment, stageFiles, stagedImageBytes } from "./ai/attachments";
import { extractPdfText } from "../ipc/pdf";
import { eyesSettingOf, photoGate as photoGateOf, type Eyes } from "./ai/sight";
import { SETTINGS, useSetting } from "../settingsStore";
import { AttachmentTray } from "./ai/AttachmentTray";
import { useCliSlashCommands, withCliCommands } from "./ai/cliSlashCommands";
import { rememberModelForProvider } from "./ai/rememberedModel";
import { SlashMenu } from "./ai/SlashMenu";
import { MentionMenu } from "./ai/MentionMenu";
import { mentionKeyAction, mentionQueryAt, replaceMention, type MentionQuery } from "./ai/mentions";
import { matchSubagents } from "../agent/subagents";
import { rankFiles } from "../fileSearch";
import { SkillTokenLede } from "./ai/SkillTokenLede";
import { draftSpans, joinSkillToken, skillTokenCaret, skillTokenOf, splitSkillToken } from "./ai/skillToken";
import { ComposerHighlight } from "./ai/ComposerHighlight";
import { skillLedes, useSkillAppearances } from "../skillAppearance";
import {
  EXPLAIN_PREFIX,
  GOAL_PREFIX,
  MISSION_PREFIX,
  SLASH_PROMPTS,
  replaceSlashWord,
  slashKeyAction,
  slashQueryAt,
  stepSlashIndex,
  type SlashQuery,
} from "./ai/slashCommands";
import { admitDraft, builtinSlashCommands, composeSlashMenu, loadAgentMode, modePeekText, saveAgentMode, workModeFor } from "./ai/composerCommands";
import { nativePermissionMode } from "../agent/nativePermissions";
import { notify } from "../toast";
import { GOAL_POLICIES, MODE_CHOICES, effectiveMode as effectiveModeFor, goalPolicyOf } from "./ai/autonomyLadder";
import {
  PROVIDER_GROUPS,
  defaultModelForProvider,
  isDelegateProvider,
  isManagedLocalProvider,
  providerGroupsWithCustom,
  providerName,
  providerNeedsApiKey,
} from "../agent/providers";
import { isCustomProvider, type CustomProvider } from "../customProviders";
import { ModelPicker } from "./ai/ModelPicker";
import { KIT_LABEL } from "../agent/kit";
import { KlideMark, ProviderLogo } from "./ai/icons";
import { conversationMark } from "../modelIdentity";
import {
  canonicalWorkspaceRoot,
  linkedProjectForPath,
} from "../projectPaths";
import { listWorkspaceFiles } from "./ai/workspaceFiles";
import { FocusGitIsland } from "./FocusGitIsland";
import { isRemoteProvider } from "../ipc/machines";
import { remoteRunBlocked } from "../machineReadiness";
import { InlineMenu, type MenuOption } from "./InlineMenu";
import { conversationTitle } from "../conversationView";

type Props = {
  workspaceRoot: string | null;
  /** Text to put in the start screen's composer — a `klide://new` link's
   *  prompt. Set, never sent; `id` changes per seed so the same text twice
   *  still lands. Cleared through `onComposerSeedConsumed` once it's in. */
  composerSeed?: { id: number; text: string } | null;
  onComposerSeedConsumed?: () => void;
  branch: string | null;
  gitChangeCount: number;
  gitRefreshToken: string;
  /** Recent project roots (the same list the activity-bar popover shows). */
  projects: string[];
  chatActive: boolean;
  /** Back to the hero home — the next submit starts a fresh conversation. */
  onNewChat: () => void;
  /** Resume a saved conversation in the same live Focus chat surface. */
  onOpenConversation: (convo: Conversation) => void;
  onSubmit: FocusSubmit;
  /** The apology the canvas shows in place of a conversation local history no
   *  longer holds. The host owns it because the sidebar that navigates there
   *  is the host's. */
  conversationOpenError: { title: string } | null;
  /** A hero resume card pointed at a conversation that is gone. */
  onConversationUnavailable: (convo: Conversation) => void;
  /** Drop the apology and any rail selection — the way back to the hero. */
  onClearConversationNavigation: () => void;
  /** The rail's shared destinations — the same handler the free-mode activity
   *  bar calls, so Focus opens the identical Git view / Memory / Skills /
   *  Settings / Profile surfaces instead of parallel ones. */
  onOpenPanel: (panel: "git" | "memory" | "skills" | "settings" | "profile") => void;
  /** Open Settings straight on one section. The composer's provider picker
   *  sends keyless providers to "api" (API keys) instead of dead-ending on a
   *  row you can't run. */
  onOpenSettingsSection: (section: string) => void;
  /** The Skills list the panels read — the enabled ones join the `/` menu. */
  skills: Skill[];
  renderChat: () => ReactNode;
  /** Terminal — the native shell docked under the canvas. It stands beneath the
   *  home/chat surface rather than replacing it, so the conversation keeps its
   *  mount (run subscriptions are mount-tied) and keeps streaming while you
   *  work in the shell. One shell app-wide: the same PTY the workbench drawer
   *  shows, at the same remembered height, so opening it here doesn't start a
   *  second one. The parent renders the whole dock; this is the slot. */
  renderTerminal: () => ReactNode;
  /** Composer run settings — the same per-panel / per-model state the AI
   *  panel and Settings read (provider → model → effort → context). */
  provider: ProviderId;
  onProviderChange: (provider: ProviderId) => void;
  model: string;
  onModelChange: (model: string) => void;
  effort: string | undefined;
  onEffortChange: (effort: string | undefined) => void;
  contextWindow: number | undefined;
  onContextWindowChange: (window: number | undefined) => void;
  requireDiffReview: boolean;
  onRequireDiffReviewChange: (required: boolean) => void;
  autoApproveCommands: boolean;
  onAutoApproveCommandsChange: (enabled: boolean) => void;
  /** Focus's Workspace style: the open projects' strip, drawn across the top.
   *  With it the canvas becomes a raised card the current conversation's tab
   *  joins, and the Git island steps aside (the strip already says where you
   *  are). Absent, Focus is the classic canvas. */
  workspaceStrip?: ReactNode;
};

function basename(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}

/* ----------------------------------------------------------------- screen */

export function FocusMode({
  workspaceRoot,
  composerSeed = null,
  onComposerSeedConsumed,
  branch,
  gitChangeCount,
  gitRefreshToken,
  projects,
  chatActive,
  onNewChat,
  onOpenConversation,
  onSubmit,
  conversationOpenError,
  onConversationUnavailable,
  onClearConversationNavigation,
  onOpenPanel,
  onOpenSettingsSection,
  skills,
  renderChat,
  renderTerminal,
  provider,
  onProviderChange,
  model,
  onModelChange,
  effort,
  onEffortChange,
  contextWindow,
  onContextWindowChange,
  requireDiffReview,
  onRequireDiffReviewChange,
  autoApproveCommands,
  onAutoApproveCommandsChange,
  workspaceStrip,
}: Props) {
  // Conversation groups + the hero footer name self-hosted endpoints through
  // providerName(); subscribing keeps those labels live across a rename.
  useCustomProviders();
  const activeProjectRoot = canonicalWorkspaceRoot(workspaceRoot);
  // The same roots the rail lists — the hero's recents have to be drawn from
  // the project the rail says is open, not from a second reading of `projects`.
  const focusProjects = useMemo(
    () => railProjectRoots(projects, activeProjectRoot),
    [activeProjectRoot, projects],
  );

  const { username, avatarUrl } = useUserInfo();
  // Bumped when the composer strip's branch is clicked, so the git island can
  // pulse. A counter rather than a boolean: every click has to land, including
  // two in a row, and the island only cares that the value moved.
  const [gitPing, setGitPing] = useState(0);

  // The hero's "Continue where you left off" needs this project's recents. The
  // rail keeps its own copy for the tree — one read each, both from the same
  // durable index, rather than threading the rail's internals back out here.
  const [convos, setConvos] = useState<Conversation[]>(
    () => loadConversations<Conversation>(),
  );

  // Same-window localStorage writes do not emit the browser's `storage` event.
  // AiPanel publishes this focused index event after the first durable
  // snapshot, so a brand-new conversation reaches the hero while Focus stays
  // mounted. Leaving the chat reloads too, as a defensive fallback.
  useEffect(() => {
    const reload = () => setConvos(loadConversations<Conversation>());
    window.addEventListener(CONVERSATIONS_CHANGED_EVENT, reload);
    return () => window.removeEventListener(CONVERSATIONS_CHANGED_EVENT, reload);
  }, []);
  // A task just sent rises into its chat, once. A conversation opened from its
  // tab or the sidebar is simply there, as when switching between two.
  const [sent, setSent] = useState(false);
  useEffect(() => {
    setConvos(loadConversations<Conversation>());
    if (!chatActive) setSent(false);
  }, [chatActive]);

  const projectName = activeProjectRoot ? basename(activeProjectRoot) : null;
  const projectConvos = useMemo(() => {
    if (!activeProjectRoot) return [];
    return convos
      .filter((c) => linkedProjectForPath(c.cwd, focusProjects) === activeProjectRoot)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [activeProjectRoot, convos, focusProjects]);
  // The dispatch settings the composer edits, wherever it is mounted. Both the
  // start stage and the live Focus chat read and write this same set.
  const composerControls = useMemo<FocusComposerControls>(
    () => ({
      workspaceRoot,
      provider,
      onProviderChange,
      model,
      onModelChange,
      effort,
      onEffortChange,
      contextWindow,
      onContextWindowChange,
      requireDiffReview,
      onRequireDiffReviewChange,
      autoApproveCommands,
      onAutoApproveCommandsChange,
      onOpenSettingsSection,
      skills,
      seed: composerSeed,
      onSeedConsumed: onComposerSeedConsumed,
    }),
    [
      composerSeed,
      onComposerSeedConsumed,
      workspaceRoot,
      provider,
      onProviderChange,
      model,
      onModelChange,
      effort,
      onEffortChange,
      contextWindow,
      onContextWindowChange,
      requireDiffReview,
      onRequireDiffReviewChange,
      autoApproveCommands,
      onAutoApproveCommandsChange,
      onOpenSettingsSection,
      skills,
    ]
  );
  /** Open a conversation from the hero's resume cards. The rail resolves its
   *  own rows; this is the same guard for the cards, which read the same
   *  possibly-stale snapshot. */
  function openHistoryConversation(conversation: Conversation) {
    const resolved = retrievableConversation(
      conversation.id,
      loadConversations<Conversation>(),
    );
    if (!resolved) {
      onConversationUnavailable(conversation);
      return;
    }
    onOpenConversation(resolved);
  }

  // The rows above the tree. Focus opens surfaces; it has no floating panels of
  // its own, so it lists no panel tools — that is the one place the two shells'
  // rails legitimately differ, and it is a difference in this array, not in two
  // components. Everything both shells *can* reach sits in the same slot in
  // both, so the rail does not rearrange itself when you switch layouts.

  return (
    <div className="klide-focus-shell" data-style={workspaceStrip ? "workspace" : undefined}>
      {workspaceStrip}
      {/* No rail here. The host renders the app's one sidebar for every
          surface (App.tsx) — Focus drawing its own copy meant a mode change
          unmounted one rail and mounted another, which replayed its entrance
          animation and lost the tree's state. Focus supplies its own `nav`,
          its own conversation handlers and its own foot controls from up
          there; this shell is the canvas beside it. */}

      {/* ── Canvas ────────────────────────────────────────────────── */}
      {/* Its top inset is the title-bar band, so that strip drags the window
          too — the canvas below it keeps its own clicks. */}
      <main className="klide-focus-main" data-tauri-drag-region>
        {workspaceRoot && !chatActive && !conversationOpenError ? (
          <FocusGitIsland
            workspaceRoot={workspaceRoot}
            branch={branch}
            changeCount={gitChangeCount}
            avatarUrl={avatarUrl}
            profileInitials={initialsOf(username || "?")}
            refreshToken={gitRefreshToken}
            pingToken={gitPing}
            onOpen={() => onOpenPanel("git")}
          />
        ) : null}
        <div className="klide-focus-current-surface">
        {conversationOpenError ? (
          <ConversationRetrievalError
            title={conversationOpenError.title}
            onBack={() => {
              onClearConversationNavigation();
              onNewChat();
            }}
          />
        ) : chatActive ? (
          <div
            className={sent ? "klide-focus-chat-in" : undefined}
            style={{
              flex: 1,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
            }}
          >
            {/* A race renders with no chrome of its own here: the racers sit
                side by side in `renderChat`, and everything race-wide — the
                shared composer, the way out — lives in the floating pilot box
                the parent draws over the split. */}
            {renderChat()}
          </div>
        ) : (
          <FocusHome
            projectName={projectName}
            branch={branch}
            onPingGit={() => setGitPing((n) => n + 1)}
            // Four: `.klide-focus-card-grid` is a four-column grid that the
            // last row fills — three resume cards left a hole in the row.
            recent={projectConvos.slice(0, 4)}
            onOpenConversation={openHistoryConversation}
            onSubmit={(...task) => {
              setSent(true);
              return onSubmit(...task);
            }}
            controls={composerControls}
          />
        )}
        </div>
        {/* Terminal — a bottom dock under the canvas, not a replacement for it:
            the conversation (or the home hero) stays put above and keeps its
            mount, so a running turn is never interrupted by reaching for a
            shell. The parent owns the whole dock — height, drag handle, slide —
            because the drawer's height is remembered app-wide; this is only
            the slot it lands in. */}
        {renderTerminal()}
      </main>
    </div>
  );
}

function ConversationRetrievalError({
  title,
  onBack,
}: {
  title: string;
  onBack: () => void;
}) {
  return (
    <section
      className="klide-focus-conversation-error"
      aria-labelledby="klide-focus-conversation-error-title"
    >
      <pre aria-hidden="true">{String.raw`       .--------.
      /        /|
     +--------+ |
     |  404   | |
     |  ...   | /
     +--------+`}</pre>
      <h1 id="klide-focus-conversation-error-title">Conversation unavailable</h1>
      <p>
        <span>“{title}”</span> is no longer in local history. It may have been
        removed, or its saved record may be damaged.
      </p>
      <button type="button" onClick={onBack}>Back to new task</button>
    </section>
  );
}

/* ------------------------------------------------------------ inline menu */

/** Reasoning-effort glyph — the AI panel's reflection-bars language: five
 *  bars, filled up to the chosen level; Auto shows them all at rest. */
export function EffortBars({ level, size = 16 }: { level: number; size?: number }) {
  const heights = [5, 7, 9, 11, 13];
  return (
    <svg width={size} height={size * 0.875} viewBox="0 0 16 14" aria-hidden>
      {heights.map((h, i) => (
        <rect
          key={i}
          x={i * 3 + 0.5}
          y={13.5 - h}
          width="2"
          height={h}
          rx="1"
          fill="currentColor"
          opacity={level > 0 && i < level ? 0.9 : 0.28}
        />
      ))}
    </svg>
  );
}


/** Context-window glyph — a simple gauge arc in the same stroke language. */
function ContextGaugeIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M5 17a8 8 0 1 1 14 0" />
      <path d="M12 13l3.5-3.5" />
    </svg>
  );
}


// Providers the hero can start a conversation on — the same groups the AI
// panel's picker shows, minus the not-yet-available rows. Each row carries
// its provider mark, ModelPicker-style.
//
// `custom` adds the "Self-hosted" stack, so an endpoint configured in Settings
// can start a Focus conversation without going through a standard AI panel
// first. Those rows are never quieted: a self-hosted endpoint may need no auth
// at all, and the ones that do resolve a `${VAR}` reference outside the
// keychain — "no key" there is not the same signal it is for a hosted API.
//
// A provider in `keyless` has no key Rust can resolve, so it can't run: the row
// is quieted and routes to Settings → API keys instead of being selectable, and
// a stack whose every row is keyless is quieted along with them.
export function buildProviderOptions(
  custom: CustomProvider[],
  keyless: ReadonlySet<string>,
  onOpenKeySettings: () => void,
  llamaSetupMode: LlamaSetupMode = "klide",
  missingClis: ReadonlySet<string> = new Set(),
  // A Remote machine is chosen: offer only what runs there (Claude Code, Kit on
  // a hosted API), judged by the machine's last check through the same rule
  // Move and a remote start use (`remoteRunBlocked`). `provider` + `model` are
  // the composer's: a routed model runs its CLI on a key, not the CLI's login.
  remote?: { setup: Parameters<typeof remoteRunBlocked>[0]; provider?: string; model?: string | null; onAuthorize: () => void },
  // Missing CLIs Klide has an official installer for: the row opens the
  // install window instead of only dimming.
  install?: { installable: ReadonlySet<string>; run: (id: string) => void },
): MenuOption[] {
  return providerGroupsWithCustom(custom).flatMap((group) => {
    // Delegate CLIs belong here too. They run on the subscription you already
    // pay for — no API key anywhere in Klide — and the canvas mounts their
    // session instead of a message list, which is a different surface but the
    // same conversation. Their installation status dims missing executables;
    // API key status has nothing to say about their own CLI login.
    const items = group.items.filter((item) => item.available && isSelectedLlamaProvider(item.id, llamaSetupMode) && (!remote || isRemoteProvider(item.id)))
      .sort((a, b) => Number(missingClis.has(a.id)) - Number(missingClis.has(b.id)));
    if (items.length === 0) return [];
    const rows: MenuOption[] = items.map((item) => {
      // A delegate is exempt by construction, not by luck: it authenticates
      // through its own CLI login, so "no API key" is not a statement about it.
      // On a machine: a CLI agent needs installing (and its login, unless
      // routed to a key) there, an API needs its key synced there.
      const remoteBlock = remote ? remoteRunBlocked(remote.setup, item.id, item.id === remote.provider ? remote.model : undefined) : null;
      const missingKey = remote
        ? !!remoteBlock
        : keyless.has(item.id) && !isCustomProvider(item.id) && !isDelegateProvider(item.id);
      const installCli = !remote && !!install && missingClis.has(item.id) && install.installable.has(item.id);
      return {
        label: item.name,
        value: item.id,
        icon: <ProviderLogo id={item.id} size={17} />,
        dimmed: missingKey || (!remote && missingClis.has(item.id)),
        // No caption: the quieted row plus its ↗ already say "not set up, and
        // here's the way out". A sentence under every hosted provider would
        // turn a glance into a read.
        resolve: missingKey
          ? remote
            ? { title: `${remoteBlock?.why ?? item.name} — open Machines`, run: remote.onAuthorize }
            : { title: `${item.name} has no API key — open Settings`, run: onOpenKeySettings }
          : installCli
            ? { title: `Install ${item.name}`, run: () => install!.run(item.id) }
            : undefined,
      };
    });
    return [
      {
        label: group.label,
        value: `__heading_${group.label}`,
        heading: true,
        dimmed: rows.every((row) => row.dimmed),
      },
      ...rows,
    ];
  });
}

/** Hosted providers offered in the picker — the rows worth probing for a key. */
const KEYED_PROVIDERS = PROVIDER_GROUPS.flatMap((group) => group.items).filter(
  (item) => item.available && providerNeedsApiKey(item.id),
);

/** The effort menu for one model's own set of levels. The set is a backend
 *  fact (see `src/reflectionLevels.ts`) — Codex publishes a different one per
 *  model — so the rows are built per pair, never from a fixed table. */
function effortOptionsFor(levels: readonly string[], vibeThinking: boolean): MenuOption[] {
  if (vibeThinking) {
    return levels.map((level) => ({ label: vibeThinkingLabel(level), value: level }));
  }
  return [
    {
      label: "Provider default",
      value: undefined,
      caption: "Let the provider use its default effort",
      icon: <EffortBars level={0} />,
    },
    ...levels.map((level) => ({
      label: level,
      value: level,
      caption: reflectionCaption(level),
      icon: <EffortBars level={reflectionBarLevel(level, levels)} />,
    })),
  ];
}

/* ------------------------------------------------------------------- home */

/** Keyed providers with no saved key — the menu greys them with a
 *  "needs a key" row. Shared by the composer and Watch CI. A new `version`
 *  asks again. */
export function useKeylessProviders(version = 0): ReadonlySet<string> {
  const [keylessProviders, setKeylessProviders] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );

  useEffect(() => {
    let cancelled = false;
    void Promise.all(
      KEYED_PROVIDERS.map(async (item) => {
        try {
          const status = await readProviderKeyStatus(item.id);
          return status.hasKey ? null : item.id;
        } catch {
          return null;
        }
      }),
    ).then((probed) => {
      if (!cancelled) setKeylessProviders(new Set(probed.filter((id): id is ProviderId => !!id)));
    });
    return () => {
      cancelled = true;
    };
  }, [version]);
  return keylessProviders;
}

export const STARTERS = [
  {
    title: "Explain this repository",
    sub: "See how the key files fit together.",
    prompt: "Read this repository and explain what it does. Show me where to start reading and trace one example through the key files. Leave the files unchanged.",
    icon: RepositoryGuideIcon,
  },
  {
    title: "Help me run this project",
    sub: "Find the steps to run it locally.",
    prompt: "Check the README and project configuration. Show me the prerequisites, the commands to run this project locally, and how to tell if it worked. Ask before installing anything or running commands.",
    icon: RunProjectIcon,
  },
  {
    title: "Start my first task",
    sub: "Plan a small change and test it.",
    prompt: "Help me choose a small first task in this project. Ask what I want to accomplish, then suggest a change and how to test it. Wait for my approval before making changes.",
    icon: FirstTaskIcon,
  },
] as const;

function TaskStarters({ root, input }: { root: string; input: RefObject<HTMLTextAreaElement | null> }) {
  const { text, attachments, setText } = useComposerDraft(composerDraftKey(root, "focus-start"));
  // Let people try another suggestion until they start editing their own draft.
  const hidden = attachments.length > 0 || (!!text && !STARTERS.some(s => s.prompt === text));

  return (
    <div className="klide-focus-card-area klide-focus-starters" inert={hidden} aria-hidden={hidden}>
      <div className="klide-focus-rise" data-beat="1">
        <div className="klide-focus-card-label">Choose a prompt to edit or write your own.</div>
        <div className="klide-focus-card-grid">
          {STARTERS.map(({ title, sub, prompt, icon }, index) => (
            <HomeCard key={title} title={title} sub={sub} icon={icon} index={index} current={text === prompt}
              onClick={() => {
                setText(prompt);
                input.current?.focus();
              }}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

/** Focus home's counterpart to the live AI panel's + menu. It persists the
 *  selected mode before the first message hands off to AiPanel, so the first
 *  run and every later turn share one mode/review setting.
 *
 *  The Goal policy lives in here too, as rows rather than as the foot bar's
 *  cycling note: before a run exists there is nothing for a standing note to
 *  report on, and the start stage should read as one line of intent. Once the
 *  first message lands, AiPanel's foot bar carries the note as usual. */
function FocusAddMenu({
  artifactOutput,
  onArtifactOutputChange,
  workspaceRoot,
  mode,
  supportsTools,
  providerDelegatesWork,
  onModeChange,
  onAddFile,
  canAttachFiles,
  photoGate,
  onAttachFiles,
  requireDiffReview,
  autoApproveCommands,
  onRequireDiffReviewChange,
  onAutoApproveCommandsChange,
  openFilesRequest = 0,
}: {
  workspaceRoot: string | null;
  mode: AgentMode;
  supportsTools: boolean;
  /** A delegate CLI does its own editing, so Goal mode never depends on the
   *  tool-support probe Klide runs for wire providers. */
  providerDelegatesWork: boolean;
  onModeChange: (mode: AgentMode) => void;
  onAddFile: (path: string) => void;
  /** False for a delegate CLI, which takes text on its stdin and nothing else. */
  canAttachFiles: boolean;
  /** What the attach row may promise about a photo — the model sees, other
   *  eyes will describe it, or documents only (see ./ai/sight.ts). */
  photoGate: ReturnType<typeof photoGateOf>;
  onAttachFiles: (files: File[]) => void;
  requireDiffReview: boolean;
  autoApproveCommands: boolean;
  onRequireDiffReviewChange: (v: boolean) => void;
  onAutoApproveCommandsChange: (v: boolean) => void;
  /** Bumped by the composer when a command wants the file list open — `/explain`
   *  has nothing to explain until a file is picked. Zero means never asked. */
  openFilesRequest?: number;
  artifactOutput: ArtifactOutput | null;
  onArtifactOutputChange: (value: ArtifactOutput | null) => void;
}) {
  const [view, setView] = useState<"actions" | "files">("actions");
  // The OS file picker, for a photo or document that isn't in the workspace.
  const pickerRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<string[] | null>(null);
  const [fileQuery, setFileQuery] = useState("");
  const fileSearchRef = useRef<HTMLInputElement>(null);
  const {
    open,
    pos,
    triggerRef,
    menuRef,
    openMenu,
    close,
  } = usePortalMenu({
    closeOnOutsideClick: true,
    computePos: (rect) => {
      const width = 238;
      // Bottom-anchored above the trigger, so the room it has is whatever sits
      // above it minus the two 8px margins — not a fixed number. Goal's policy
      // rows take the stack past 350px, which a fixed cap simply cut off; the
      // ceiling only bites on a short window, and then the body scrolls.
      return {
        bottom: Math.round(window.innerHeight - rect.top + 8),
        left: Math.round(Math.min(Math.max(8, rect.left), window.innerWidth - width - 8)),
        maxHeight: Math.max(160, Math.min(560, Math.round(rect.top - 16))),
      };
    },
  });

  useEffect(() => {
    setFiles(null);
    setFileQuery("");
    setView("actions");
    close();
  }, [workspaceRoot, close]);

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") close();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  async function showFiles() {
    if (!workspaceRoot) return;
    setView("files");
    setFileQuery("");
    requestAnimationFrame(() => fileSearchRef.current?.focus());
    if (files !== null) return;
    try {
      setFiles(await listWorkspaceFiles(workspaceRoot));
    } catch {
      setFiles([]);
    }
  }

  function toggle() {
    if (open) {
      close();
      return;
    }
    setView("actions");
    openMenu();
  }

  useEffect(() => {
    if (openFilesRequest === 0) return;
    openMenu();
    void showFiles();
    // showFiles is a plain function of this render; the request counter is
    // the one signal this effect answers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openFilesRequest]);

  // Through the shared ladder. A delegate CLI does its own editing, so Goal
  // mode stays open to it even though Klide never probed its tool support —
  // the same exemption the AI panel applies.
  const effectiveMode = effectiveModeFor({
    mode,
    modelSupportsTools: supportsTools,
    providerDelegatesWork,
  });
  const activePolicy = goalPolicyOf(requireDiffReview, autoApproveCommands);
  const matchingFiles = (files ?? [])
    .filter((path) => !fileQuery || isSubsequence(fileQuery, path))
    .slice(0, 12);

  return (
    <div style={{ display: "flex", flexShrink: 0 }}>
      <input
        ref={pickerRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = ""; // so picking the same file twice still fires
          close();
          if (files.length) onAttachFiles(files);
        }}
      />
      <button
        ref={triggerRef}
        type="button"
        onClick={toggle}
        title="Add files and more"
        aria-label="Add files and choose a mode"
        aria-haspopup="menu"
        aria-expanded={open}
        className="klide-focus-add"
        data-open={open || undefined}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
          <path d="M12 5v14M5 12h14" />
        </svg>
      </button>
      {open && pos && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={view === "files" ? "Add a file" : "Add files and choose a mode"}
          className="popover-enter menu-glass klide-focus-add-menu"
          style={{ left: pos.left, bottom: pos.bottom, maxHeight: pos.maxHeight, zIndex: Z.popover }}
        >
          {view === "files" ? (
            <>
              <div className="klide-focus-add-menu-header">
                <button type="button" onClick={() => setView("actions")} aria-label="Back to actions">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m15 18-6-6 6-6" />
                  </svg>
                </button>
                <input
                  ref={fileSearchRef}
                  value={fileQuery}
                  onChange={(e) => setFileQuery(e.target.value)}
                  placeholder="Find a workspace file…"
                  aria-label="Find a workspace file"
                />
              </div>
              <div className="klide-focus-add-file-list menu-scroll">
                {files === null ? (
                  <div className="klide-focus-add-empty">Loading files…</div>
                ) : matchingFiles.length === 0 ? (
                  <div className="klide-focus-add-empty">No matching files</div>
                ) : matchingFiles.map((path) => (
                  <button
                    key={path}
                    type="button"
                    role="menuitem"
                    title={path}
                    onClick={() => {
                      close();
                      onAddFile(path);
                    }}
                  >
                    {path}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className="klide-focus-add-menu-scroll menu-scroll">
              <button
                type="button"
                role="menuitem"
                className="klide-focus-add-menu-row"
                disabled={!workspaceRoot}
                onClick={() => void showFiles()}
              >
                <span>Add file</span>
                <span className="klide-focus-add-menu-meta">@</span>
              </button>
              {/* A photo or document from anywhere — the workspace row above
                  attaches by path, this one attaches the file itself. */}
              <button
                type="button"
                role="menuitem"
                className="klide-focus-add-menu-row"
                disabled={!canAttachFiles}
                title={canAttachFiles ? photoGate.menuTitle : "This CLI takes text only"}
                onClick={() => pickerRef.current?.click()}
              >
                <span>
                  {photoGate.menuLabel}
                  <small>{photoGate.allowPhotos ? (photoGate.stagedNote ? `Attach an image or text file — ${photoGate.stagedNote.toLowerCase()}` : "Attach an image or text file") : "Attach a text file"}</small>
                </span>
                <AttachIcon size={14} />
              </button>
              <ConnectorsMenu onNavigate={close} />
              <div className="klide-focus-add-menu-divider" />
              <ArtifactOutputRows value={artifactOutput} disabled={!supportsTools && !providerDelegatesWork} onChange={(value) => { onArtifactOutputChange(value); if (value) onModeChange("goal"); }} />
              {MODE_CHOICES.map((choice) => {
                const disabled = choice.mode === "goal" && !supportsTools;
                // Chat has no row: a tool-less model that collapsed Work to
                // it still shows Work as the pick, greyed.
                const active = choice.mode === effectiveMode || (effectiveMode === "chat" && choice.mode === mode);
                return (
                  <button
                    key={choice.mode}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    disabled={disabled}
                    title={disabled ? "This model cannot use edit tools" : choice.description}
                    className="klide-focus-add-menu-row"
                    onClick={() => {
                      if (disabled) return;
                      onModeChange(choice.mode);
                      close();
                    }}
                  >
                    <span>
                      {choice.label}
                      <small>{choice.description}</small>
                    </span>
                    {active ? (
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    ) : null}
                  </button>
                );
              })}
              {/* Only Work has gates to set, so the policy rows appear only
                  when Work is what the first run will actually be. */}
              {effectiveMode === "goal" && (
                <>
                  <div className="klide-focus-add-menu-divider" />
                  <div className="klide-focus-add-menu-caption">When it edits</div>
                  {GOAL_POLICIES.map((policy) => {
                    const active = policy.key === activePolicy.key;
                    return (
                      <button
                        key={policy.key}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        title={policy.description}
                        className="klide-focus-add-menu-row"
                        onClick={() => {
                          onRequireDiffReviewChange(policy.review);
                          onAutoApproveCommandsChange(policy.commands);
                          close();
                        }}
                      >
                        <span>
                          {policy.label}
                          <small>{policy.description}</small>
                        </span>
                        {active ? (
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M20 6 9 17l-5-5" />
                          </svg>
                        ) : null}
                      </button>
                    );
                  })}
                </>
              )}
            </div>
          )}
        </div>,
        document.body
      )}
    </div>
  );
}

/** A first turn leaving the start stage. `mode` is set only when a slash
 *  command pinned one (/init → goal, /interview → plan); a typed task rides in
 *  whatever mode the composer's + menu shows. */
export type FocusSubmit = (
  text: string,
  attachments: Attachment[],
  opts?: { mode?: AgentMode },
) => void;

/** Everything the start-stage composer needs beyond its own draft. Keeping the
 *  dispatch controls bundled leaves FocusHome's boundary readable. */
export type FocusComposerControls = {
  workspaceRoot: string | null;
  /** A draft handed in from outside (a `klide://new` link), applied once. */
  seed?: { id: number; text: string } | null;
  onSeedConsumed?: () => void;
  provider: ProviderId;
  onProviderChange: (provider: ProviderId) => void;
  model: string;
  onModelChange: (model: string) => void;
  effort: string | undefined;
  onEffortChange: (effort: string | undefined) => void;
  contextWindow: number | undefined;
  onContextWindowChange: (window: number | undefined) => void;
  requireDiffReview: boolean;
  onRequireDiffReviewChange: (required: boolean) => void;
  /** The full-auto rung's command half: shell commands run without a
   *  permission prompt. Per-conversation and never persisted. */
  autoApproveCommands: boolean;
  onAutoApproveCommandsChange: (enabled: boolean) => void;
  onOpenSettingsSection: (section: string) => void;
  /** The Skills list the panels read — the enabled ones join the `/` menu. */
  skills: Skill[];
};

/** The bottom-anchored task dock: context strip, textarea, and the provider /
 *  model / effort / context controls that decide how a new run is dispatched. */
const MachineConversations = lazy(() => import("./MachineConversations"));
const ConnectModelDialog = lazy(() => import("./ConnectModelDialog"));

export function FocusComposer({
  onOpenConversation,
  controls,
  branch,
  onPingGit,
  onSubmit,
  placeholder = "Describe a task or ask a question…",
  autoFocus = true,
  inputRef,
}: {
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  onOpenConversation?: (conversation: Conversation) => void;
  controls: FocusComposerControls;
  branch?: string | null;
  onPingGit?: () => void;
  onSubmit: FocusSubmit;
  placeholder?: string;
  autoFocus?: boolean;
}) {
  const {
    workspaceRoot,
    provider,
    onProviderChange,
    model,
    onModelChange,
    effort,
    onEffortChange,
    contextWindow,
    onContextWindowChange,
    requireDiffReview,
    onRequireDiffReviewChange,
    autoApproveCommands,
    onAutoApproveCommandsChange,
    onOpenSettingsSection,
    skills,
    seed,
    onSeedConsumed,
  } = controls;
  const { text: draft, setText: setDraft, attachments, setAttachments } = useComposerDraft(composerDraftKey(workspaceRoot, "focus-start"));
  // A link's prompt replaces the draft and waits, cursor at the end, for you
  // to read it and press Enter — a link can put words here but never send them.
  useEffect(() => {
    if (!seed) return;
    setDraft(seed.text);
    onSeedConsumed?.();
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed?.id]);
  const [artifactOutput, setArtifactOutput] = useState<ArtifactOutput | null>(null);
  const [focused, setFocused] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [supportsVision, setSupportsVision] = useState(false);
  // Who describes a photo when this model cannot see one, or null when nobody
  // can (see ./ai/sight.ts). Asked only for a blind wire model.
  const [eyes, setEyes] = useState<Eyes | null>(null);
  const [harnessSettings] = useSetting(SETTINGS.harnessSettings);
  const [pasteLongTextAsFile] = useSetting(SETTINGS.pasteLongTextAsFile);
  const [agentMode, setAgentMode] = useState<AgentMode>(loadAgentMode);
  // The native permission the panel will run a delegate under — /mode reports
  // it, as the panel's /mode does.
  const [nativePermissions] = useSetting(SETTINGS.nativePermissions);
  const [supportsTools, setSupportsTools] = useState(true);
  // The reasoning efforts this provider+model accepts. Empty means the pair
  // has no such dial, and the control stays off the composer entirely rather
  // than offering a knob nothing reads.
  const [effortLevels, setEffortLevels] = useState<string[]>([]);
  const vibeThinking = provider === "vibe";
  const [defaultThinking, setDefaultThinking] = useState<string>();
  const selectedThinking = reflectionLevelWithin(effort, effortLevels) ?? defaultThinking;
  // The window this model is trained to. For Ollama it bounds the cap picker;
  // for everyone else it is the whole story, shown and not picked — a hosted
  // API has no request field for a smaller window, and a self-hosted server
  // owns its own. 0 until detected.
  const [detectedWindow, setDetectedWindow] = useState(0);
  const localRef = useRef<HTMLTextAreaElement>(null);
  const taRef = inputRef ?? localRef;
  // The same element as taRef, in state: the skill lede reads the textarea's
  // own metrics, and a ref doesn't re-render when it lands.
  const [taEl, setTaEl] = useState<HTMLTextAreaElement | null>(null);
  // Room the skill lede takes on the first line, measured by the lede itself.
  const [ledeIndent, setLedeIndent] = useState(0);
  // The `/` menu: open while the draft is a lone `/word`, closed otherwise.
  const [slash, setSlash] = useState<SlashQuery | null>(null);
  const cliCommandNames = useCliSlashCommands(provider, workspaceRoot, slash !== null);
  const [slashIdx, setSlashIdx] = useState(0);
  // The `@` menu: open while the caret stands in an `@word`. The same rows
  // the workbench composer shows — subagents when the `@` opens the message,
  // workspace files anywhere — through the shared `mentions.ts` rule, so a
  // first turn typed here reads exactly like one typed in the panel.
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  useEffect(() => { setMentionFiles([]); setMention(null); }, [workspaceRoot]);
  async function ensureMentionFiles() {
    if (!workspaceRoot || mentionFiles.length > 0) return;
    try { setMentionFiles(await listWorkspaceFiles(workspaceRoot)); } catch {}
  }
  const mentionSubagents = mention?.atStart ? matchSubagents(mention.query) : [];
  const mentionPaths = mention !== null ? rankFiles(mentionFiles, mention.query) : [];
  const mentionTotal = mentionSubagents.length + mentionPaths.length;
  // A mode one command pinned to the next send (/explain reads → plan). Cleared
  // when the turn leaves or the draft is emptied, so it never outlives its
  // command.
  const [nextSendMode, setNextSendMode] = useState<AgentMode | null>(null);
  // Counter the + menu watches to open straight onto the file list.
  const [openFilesRequest, setOpenFilesRequest] = useState(0);
  // The model list for the chosen provider — the same discovery command the
  // AI panel and Settings use. Ollama's choices come from its installed models.
  const [models, setModels] = useState<string[]>([]);
  // Hosted providers with no key Rust can resolve. Probed once per mount —
  // opening Settings unmounts Focus, so coming back re-probes and a provider
  // you just configured stops reading as keyless. A failed probe leaves the
  // row alone rather than quieting a provider that might work.
  const [connectVersion, setConnectVersion] = useState(0);
  const [connecting, setConnecting] = useState(false);
  const [ollamaChecked, setOllamaChecked] = useState(false);
  const keylessProviders = useKeylessProviders(connectVersion);

  // Self-hosted endpoints, from the shared store — it refreshes on mount and
  // republishes on add/rename/remove, so the stack here matches Settings
  // without leaving Focus.
  const [localModelVersion, setLocalModelVersion] = useState(0);
  useEffect(() => {
    const refresh = () => setLocalModelVersion((n) => n + 1);
    window.addEventListener(LOCAL_MODEL_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(LOCAL_MODEL_CHANGED_EVENT, refresh);
  }, []);
  const customProviders = useCustomProviders();
  const llamaSetupMode = useLlamaSetupMode();
  const { missing: missingDelegateClis, installable: installableClis, refresh: refreshMissingClis } = useMissingDelegates();
  // Which missing CLI's install window is open — Settings › Coding agents' window.
  const [installFor, setInstallFor] = useState<string | null>(null);
  const [browse, setBrowse] = useState<{ machines: Machine[]; initial: string; root: string } | null>(null);
  const [addMachineOpen, setAddMachineOpen] = useState(false);
  const providerMenuOptions = useMemo(
    () => buildProviderOptions(customProviders, keylessProviders, () => onOpenSettingsSection("api"), llamaSetupMode, missingDelegateClis,
      undefined, { installable: installableClis, run: setInstallFor }),
    [customProviders, keylessProviders, onOpenSettingsSection, llamaSetupMode, missingDelegateClis, installableClis],
  );

  useEffect(() => {
    let cancelled = false;
    // defaultModelForProvider resolves a self-hosted id through the custom
    // store, so an endpoint's pinned default is offered even if /models is
    // unreachable.
    const fallback = [model, defaultModelForProvider(provider)].filter(Boolean) as string[];
    setModels(provider === "ollama" ? [] : Array.from(new Set(fallback)));
    setOllamaChecked(false);
    listProviderModels(provider)
      .then((list) => {
        if (cancelled) return;
        if (provider === "ollama") {
          setModels(list);
          const next = list.includes(model) ? model : list[0] ?? "";
          if (next !== model) onModelChange(next);
        } else if (list.length > 0) {
          setModels(list);
          if (provider === "llamacpp" && !list.includes(model)) onModelChange(list[0]);
        }
      })
      .catch(() => {
        /* Keep the initial choices when discovery fails. */
      })
      .finally(() => { if (!cancelled) setOllamaChecked(true); });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, localModelVersion]);

  useEffect(() => {
    let cancelled = false;
    queryModelSupportsTools(provider, model)
      .then((supported) => {
        if (!cancelled) setSupportsTools(supported);
      })
      .catch(() => {
        if (!cancelled) setSupportsTools(true);
      });
    return () => {
      cancelled = true;
    };
  }, [provider, model]);

  useEffect(() => {
    let cancelled = false;
    setDetectedWindow(0);
    readProviderContextWindow(provider, model)
      .then((window) => {
        if (!cancelled && window !== null && window > 0) setDetectedWindow(window);
      })
      .catch(() => {
        /* the label reads "auto ctx" until the model is reachable */
      });
    return () => {
      cancelled = true;
    };
  }, [provider, model]);

  useEffect(() => {
    let cancelled = false;
    setEffortLevels([]);
    setDefaultThinking(undefined);
    const reasoning = provider === "vibe"
      ? readModelCapabilities(provider, model, false)
      : queryModelReflectionLevels(provider, model).then((reasoningLevels) => ({
          reasoningLevels,
          defaultReasoningLevel: undefined,
        }));
    reasoning
      .then(({ reasoningLevels, defaultReasoningLevel }) => {
        if (cancelled) return;
        const sorted = sortReflectionLevels(reasoningLevels);
        setDefaultThinking(defaultReasoningLevel);
        setEffortLevels(sorted);
        // A level saved for another model can be one this one never offers
        // (`minimal` on a Codex model, say). Drop it rather than send a level
        // the CLI rejects.
        if (effort && !sorted.includes(effort)) onEffortChange(undefined);
      })
      .catch(() => {
        if (!cancelled) setEffortLevels([]);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, model]);

  // Vision is a per-model fact. A blind model no longer strands a staged
  // photo on its own: the eyes effect below asks who could describe it, and
  // retains staged photos while metadata loads (documents are text — they
  // always travel).
  useEffect(() => {
    let cancelled = false;
    queryModelSupportsVision(provider, model)
      .then((supported) => {
        if (!cancelled) setSupportsVision(supported);
      })
      .catch(() => {
        if (!cancelled) setSupportsVision(false);
      });
    return () => {
      cancelled = true;
    };
  }, [provider, model]);

  const eyesSetting = eyesSettingOf(harnessSettings);
  const eyesSettingKey = eyesSetting ? `${eyesSetting.provider}/${eyesSetting.model}` : "";
  useEffect(() => {
    if (supportsVision || (isDelegateProvider(provider) && provider !== "opencode")) {
      setEyes(null);
      return;
    }
    let cancelled = false;
    resolveEyes(provider, model, eyesSetting, workspaceRoot)
      .then((found) => {
        if (cancelled) return;
        setEyes(found);
      })
      .catch(() => {
        if (cancelled) return;
        setEyes(null);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, model, supportsVision, eyesSettingKey, workspaceRoot]);
  const gate = photoGateOf(supportsVision, eyes);

  useEffect(() => {
    if (autoFocus) taRef.current?.focus();
  }, [autoFocus]);

  // Focus runs every agent headless, and a headless Delegate takes photos and
  // documents like any model (`delegate/images.rs`).
  const canAttachFiles = true;

  // A wired skill typed into the composer reads as itself. The draft still
  // holds `/visualise ` — that is what the model is sent — and the textarea
  // shows only what follows it, with the lede drawn over the head of the line.
  const skillAppearances = useSkillAppearances();
  const ledes = useMemo(() => skillLedes(skills, skillAppearances), [skills, skillAppearances]);
  const { token: skillToken, body: draftBody } = splitSkillToken(draft, ledes);
  // A command inside the sentence is drawn by the layer behind the textarea.
  const bodySpans = useMemo(() => draftSpans(draftBody, ledes), [draftBody, ledes]);
  const highlighted = bodySpans.some((s) => s.skill);

  // The box grows with what you typed or pasted — up to 40% of the window,
  // never below the stylesheet's 168px — and scrolls only past that. An empty
  // draft hands the height back to the stylesheet's min-height.
  useEffect(() => {
    const ta = taEl;
    if (!ta) return;
    if (draftBody === "") { ta.style.height = ""; ta.style.maxHeight = ""; return; }
    // Resizing the window or sidebar can wrap a starter onto more lines.
    // Ignore height changes caused by our own measurement.
    let width = 0;
    const fit = () => {
      if (!ta.clientWidth || ta.clientWidth === width) return;
      width = ta.clientWidth;
      const cap = Math.max(168, Math.round(window.innerHeight * 0.4));
      ta.style.maxHeight = `${cap}px`;
      ta.style.height = "auto";
      ta.style.height = `${Math.min(ta.scrollHeight, cap)}px`;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(ta);
    return () => observer.disconnect();
  }, [taEl, draftBody]);

  const whereItRuns = useWhereItRuns({
    workspaceRoot, provider, model,
    onAddMachine: () => setAddMachineOpen(true),
    onBrowse: onOpenConversation && workspaceRoot
      ? (machines, initial) => setBrowse({ machines, initial, root: workspaceRoot }) : undefined,
    onOpenMachineSettings: () => onOpenSettingsSection("machines"),
  });

  const [checking, setChecking] = useState(false);
  const inFlight = useRef(false);
  const revision = useRef(0);
  // A slow SSH check must never clear newer edits or submit after navigation.
  useLayoutEffect(() => () => { revision.current++; }, [
    workspaceRoot, whereItRuns.selected, provider, model, draft, attachments, artifactOutput, nextSendMode,
  ]);

  const sendChecked: FocusSubmit = async (...args) => {
    if (inFlight.current) return;
    if (whereItRuns.remote) {
      const before = revision.current;
      inFlight.current = true;
      setChecking(true);
      try {
        await whereItRuns.verify();
        if (revision.current !== before) return;
      } catch (error) {
        if (revision.current === before) {
          const reason = error instanceof Error ? error.message : String(error);
          notify(`Couldn’t start on ${whereItRuns.display}. ${reason.replace(/[. ]+$/, "")}. Your draft is still here. Try again.`, { tone: "warn" });
        }
        return;
      } finally {
        inFlight.current = false;
        setChecking(false);
      }
    }
    clearDraft();
    setAttachments([]);
    setNextSendMode(null);
    onSubmit(...args);
  };

  function submit() {
    const text = draft.trim();
    // The panel's admission rule, so a first turn the panel would refuse (a
    // bare `/goal`, a lone skill lede) never leaves the start stage. An
    // attachment-only first turn is valid: a dropped screenshot is a task. A
    // `/btw` goes through as typed; the panel opens the side question.
    if (admitDraft({
      draft,
      text,
      attachments: attachments.length,
      loneSkillLede: !!skillToken && !draftBody.trim(),
      isSideQuestion: false,
      busy: false,
      missingModel: provider === "ollama" && !model,
      textOnly: false,
    }).kind === "reject") return;
    const mode = nextSendMode ?? undefined;
    sendChecked(artifactPrompt(text, artifactOutput), attachments, artifactOutput ? { mode: "goal" } : mode ? { mode } : undefined);
  }

  function changeDraft(value: string, caret: number = value.length) {
    setDraft(value);
    if (value.length === 0) setNextSendMode(null);
    const query = slashQueryAt(value, caret);
    if (query !== null) {
      setSlash(query);
      setSlashIdx(0);
      setMention(null);
      return;
    } else if (slash !== null) {
      setSlash(null);
    }
    const at = mentionQueryAt(value, caret);
    if (at !== null) {
      setMention(at);
      setMentionIdx(0);
      void ensureMentionFiles();
    } else if (mention !== null) {
      setMention(null);
    }
  }

  // Accept a menu row by absolute index — subagents first, then files. The
  // `@word` under the caret becomes `@label ` / `@path `, in draft space (the
  // skill lede is a prefix of the draft the textarea doesn't show).
  function acceptMention(idx: number) {
    if (mention === null) return;
    const text = idx < mentionSubagents.length
      ? mentionSubagents[idx]?.label
      : mentionPaths[idx - mentionSubagents.length];
    if (!text) return;
    const ta = taRef.current;
    const caret = ta ? skillTokenCaret(skillToken, ta.selectionStart) : draft.length;
    const next = replaceMention({ value: draft, start: mention.start, caret, text });
    setDraft(next.value);
    setMention(null);
    const body = next.caret - (skillTokenOf(next.value, ledes)?.prefix.length ?? 0);
    requestAnimationFrame(() => { ta?.focus(); ta?.setSelectionRange(body, body); });
  }

  async function addFiles(files: File[]) {
    if (!canAttachFiles || files.length === 0) return;
    const staged = await stageFiles(files, {
      allowPhotos: gate.allowPhotos,
      alreadyStaged: attachments.length,
      alreadyImageBytes: stagedImageBytes(attachments),
      readPdf: extractPdfText,
    });
    for (const notice of staged.notices) notify(notice.text, { tone: notice.tone });
    if (staged.attachments.length) setAttachments((prev) => [...prev, ...staged.attachments]);
  }

  function selectAgentMode(next: AgentMode) {
    setAgentMode(next);
    saveAgentMode(next);
  }

  // The start-stage `/` menu. Same vocabulary as the AI panel's, from the
  // same `builtinSlashCommands`: with no conversation yet, the commands that
  // need one (/clear, /compact, /handoff, /design) are left out. A command
  // that sends leaves through `onSubmit` like a typed task, so the handoff
  // into the panel is the one path a first turn takes.
  const providerDelegatesWork = isDelegateProvider(provider);
  const goalOrPlan = (): AgentMode => workModeFor({ modelSupportsTools: supportsTools, delegatesWork: providerDelegatesWork });
  const clearDraft = () => { setDraft(""); setSlash(null); setMention(null); };
  // A command that stays in the draft (`/goal`, a Skill) lands where it was
  // typed — see `replaceSlashWord`.
  const insertSlashPrefix = (prefix: string) => {
    const open = slash;
    const next = open === null
      ? { value: prefix, caret: prefix.length }
      : replaceSlashWord({ value: draft, start: open.start, caret: open.start + 1 + open.query.length, prefix });
    setSlash(null);
    setDraft(next.value);
    // The textarea holds the body; a wired skill is drawn as a lede, so the
    // caret lands short of the prefix that lede stands in for.
    const body = next.caret - (skillTokenOf(next.value, ledes)?.prefix.length ?? 0);
    requestAnimationFrame(() => { const ta = taRef.current; if (ta) { ta.focus(); ta.setSelectionRange(body, body); } });
  };
  const SLASH_COMMANDS = builtinSlashCommands({
    isSideQuestion: false,
    hasConversation: false,
    delegatesWork: providerDelegatesWork,
    uiConversation: false,
  }, {
    btw: () => {
      const text = draft.trim();
      sendChecked(sideQuestionDirective(text) !== null ? text : "/btw", []);
    },
    plan: () => { selectAgentMode("plan"); clearDraft(); },
    work: () => { selectAgentMode(goalOrPlan()); clearDraft(); },
    goal: () => insertSlashPrefix(GOAL_PREFIX),
    mission: () => insertSlashPrefix(MISSION_PREFIX),
    mode: () => {
      clearDraft();
      notify(modePeekText({
        provider,
        providerLabel: providerName(provider),
        // Focus runs a delegate headless, never in its terminal.
        liveTerminal: false,
        nativePermission: nativePermissionMode(provider, nativePermissions[provider]),
        effectiveMode: effectiveModeFor({ mode: agentMode, modelSupportsTools: supportsTools, providerDelegatesWork }),
        requireDiffReview,
        autoApproveCommands,
      }));
    },
    autoMode: () => {
      clearDraft(); selectAgentMode(goalOrPlan()); onRequireDiffReviewChange(false); onAutoApproveCommandsChange(false);
    },
    reviewMode: () => {
      clearDraft(); selectAgentMode(goalOrPlan()); onRequireDiffReviewChange(true); onAutoApproveCommandsChange(false);
    },
    start: async () => {
      clearDraft();
      if (!isManagedLocalProvider(provider)) {
        notify(`${providerName(provider)} runs in the cloud — there's no local server to start.`);
        return;
      }
      // No conversation surface to animate into yet, so the toast bus carries
      // the three beats the AI panel's DotGridLoader row would.
      try {
        if (await readLocalProviderStatus(provider)) {
          notify(`${providerName(provider)} is already running.`);
          return;
        }
      } catch {
        // Fall through and try to start it.
      }
      notify(`Starting ${providerName(provider)}…`);
      try {
        const started = await startLocalProvider({ provider, model });
        notify(started ? `${providerName(provider)} is ready.` : `${providerName(provider)} did not start.`, { tone: started ? "success" : "error" });
      } catch (e) {
        notify(String(e), { tone: "error" });
      }
    },
    explain: () => {
      setSlash(null);
      setDraft(EXPLAIN_PREFIX);
      setNextSendMode("plan");
      setOpenFilesRequest((n) => n + 1);
    },
    init: () => {
      sendChecked(SLASH_PROMPTS.init.text, [], { mode: SLASH_PROMPTS.init.mode });
    },
    interview: () => {
      sendChecked(SLASH_PROMPTS.interview.text, [], { mode: SLASH_PROMPTS.interview.mode });
    },
  });
  // Skills follow the built-ins; on Claude Code the CLI's own commands join
  // the head of the list — the message goes out as typed and the CLI answers
  // it (`cliSlashCommands.ts`). Mid-sentence only Skills show
  // (`composeSlashMenu`).
  const slashMatches = composeSlashMenu({
    slash,
    builtins: SLASH_COMMANDS,
    skills,
    insert: insertSlashPrefix,
    withCli: (commands) => withCliCommands(commands, cliCommandNames, providerName(provider), (prefix) => {
      setSlash(null);
      setDraft(prefix);
      requestAnimationFrame(() => { const ta = taRef.current; if (ta) { ta.focus(); ta.setSelectionRange(prefix.length, prefix.length); } });
    }),
  });
  function acceptSlash(idx: number) {
    const cmd = slashMatches[idx];
    setSlash(null);
    if (cmd) void cmd.run();
  }

  function addFile(path: string) {
    const textarea = taRef.current;
    const caret = textarea ? skillTokenCaret(skillToken, textarea.selectionStart) : draft.length;
    const before = draft.slice(0, caret);
    const after = draft.slice(caret);
    const prefix = before.length === 0 || before.endsWith(" ") ? "" : " ";
    const inserted = `${before}${prefix}@${path} `;
    const next = inserted + after;
    setDraft(next);
    setMention(null);
    const body = inserted.length - (skillTokenOf(next, ledes)?.prefix.length ?? 0);
    requestAnimationFrame(() => {
      textarea?.focus();
      textarea?.setSelectionRange(body, body);
    });
  }

  const canSend = !checking && (provider !== "ollama" || !!model) &&
    ((skillToken ? draftBody.trim().length > 0 : draft.trim().length > 0) || attachments.length > 0);
  const remoteMachine = whereItRuns.remote;
  const remoteSetup = whereItRuns.setup;
  // A Remote machine has its own agents and says so beside its name.
  const blocker = remoteMachine ? null : modelBlocker({
    provider, name: providerName(provider), model, ollamaChecked,
    missingClis: missingDelegateClis, keyless: keylessProviders,
  });
  const agentMenuOptions = useMemo(
    () => remoteMachine
      ? buildProviderOptions(customProviders, keylessProviders, () => onOpenSettingsSection("api"), llamaSetupMode, missingDelegateClis,
          { setup: remoteSetup, provider, model, onAuthorize: () => onOpenSettingsSection("machines") })
      : providerMenuOptions,
    [remoteMachine, remoteSetup, provider, model, providerMenuOptions, customProviders, keylessProviders, onOpenSettingsSection, llamaSetupMode, missingDelegateClis],
  );

  // The persistent task dock combines Codex's context ribbon with Claude's
  // bottom-anchored composer.
  return (
    <div className="klide-focus-composer-dock">
      {browse && browse.root === workspaceRoot && onOpenConversation && (
        <Suspense fallback={null}>
          <MachineConversations {...browse} onOpenSettings={() => onOpenSettingsSection("machines")} onClose={() => setBrowse(null)} onOpen={onOpenConversation} />
        </Suspense>
      )}
      {addMachineOpen && <AddMachineDialog workspaceRoot={workspaceRoot} onClose={() => setAddMachineOpen(false)} />}
      {installFor && (
        <DelegateLoginModal
          providerId={installFor as ProviderId}
          title={providerName(installFor as ProviderId)}
          workspaceRoot={workspaceRoot}
          install
          onClose={() => setInstallFor(null)}
          onExited={() => {
            const id = installFor;
            refreshMissingClis();
            // Installed now → pick it; a cancelled or failed install changes nothing.
            void readSubscriptionStatus(id).then((status) => { if (status.installed) onProviderChange(id as ProviderId); }).catch(() => {});
          }}
        />
      )}
      {connecting && (
        <Suspense fallback={null}>
          <ConnectModelDialog
            onClose={() => setConnecting(false)}
            onConnected={(nextProvider, nextModel) => {
              setConnecting(false);
              if (nextProvider !== provider) onProviderChange(nextProvider);
              if (nextModel) {
                rememberModelForProvider(nextProvider, nextModel);
                onModelChange(nextModel);
              }
              // What was missing may be there now: ask each question again.
              setConnectVersion((n) => n + 1);
              setLocalModelVersion((n) => n + 1);
              refreshMissingClis();
            }}
          />
        </Suspense>
      )}
      {((branch && onPingGit) || artifactOutput || whereItRuns) && (
        // The chosen output stands beside the branch tab, not inside it: the
        // tab carries the one git fact, the output is this turn's own. Where
        // it runs takes the opposite corner.
        <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 12, minHeight: 34 }}>
          {whereItRuns && (
            <div className="klide-where-it-runs">
              <InlineMenu label="Where it runs" width={whereItRuns.options.length > 2 ? 280 : 220} menuClassName="klide-where-menu" {...whereItRuns} />
              {whereItRuns.detail && (
                <span className="klide-machine-detail" role="status" title={whereItRuns.detail}>
                  {checking ? "Checking…" : whereItRuns.detail}
                </span>
              )}
            </div>
          )}
          <ArtifactOutputSelection value={artifactOutput} onClear={() => setArtifactOutput(null)} />
          {branch && onPingGit && (
            <div className="klide-focus-context-strip" role="group" aria-label="Task context">
              <button
                type="button"
                onClick={onPingGit}
                title={`On ${branch} — show me the git panel`}
              >
                <GitIcon size={13} />
                {branch}
              </button>
            </div>
          )}
        </div>
      )}

      {/* The card clips (`overflow: hidden` for its glass), so the `/` menu
          anchors to this wrapper and floats above the card instead. */}
      <div style={{ position: "relative" }}>
      {slash !== null && (
        <SlashMenu matches={slashMatches} activeIdx={slashIdx} onHover={setSlashIdx} onAccept={acceptSlash} ledes={ledes} />
      )}
      {mention !== null && (
        <MentionMenu subagents={mentionSubagents} files={mentionPaths} activeIdx={mentionIdx} onHover={setMentionIdx} onAccept={acceptMention} />
      )}
      <div
        className="klide-composer-surface klide-focus-composer"
        data-focused={focused || undefined}
        data-dropping={dropping || undefined}
        onDragOver={(e) => {
          if (!canAttachFiles) return;
          if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
          e.preventDefault();
          setDropping(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
        }}
        onDrop={(e) => {
          if (!canAttachFiles) return;
          e.preventDefault();
          setDropping(false);
          const files = Array.from(e.dataTransfer?.files ?? []);
          if (files.length) void addFiles(files);
        }}
      >
        <AttachmentTray
          attachments={attachments}
          onRemove={(i) => setAttachments((prev) => prev.filter((_, j) => j !== i))}
          padding="12px 14px 0"
          eyes={supportsVision ? null : eyes}
        />
        {dropping && attachments.length === 0 && (
          <div className="klide-focus-composer-drop-hint" aria-hidden="true">
            {gate.dropHint}
          </div>
        )}
        <div style={{ position: "relative", zIndex: 1 }}>
        {skillToken && (
          <SkillTokenLede
            token={skillToken}
            textarea={taEl}
            onRemove={() => changeDraft(draftBody)}
            onWidth={setLedeIndent}
          />
        )}
        {highlighted && <ComposerHighlight textarea={taEl} spans={bodySpans} />}
        <textarea
          ref={(el) => { taRef.current = el; setTaEl(el); }}
          className="klide-composer-textarea"
          name="task-prompt"
          aria-label={placeholder}
          autoComplete="off"
          style={{
            ...(skillToken ? { textIndent: ledeIndent } : null),
            ...(highlighted ? { color: "transparent", caretColor: "var(--fg-strong)" } : null),
          }}
          value={draftBody}
          onChange={(e) => changeDraft(joinSkillToken(skillToken, e.target.value), skillTokenCaret(skillToken, e.target.selectionStart ?? 0))}
          onFocus={() => setFocused(true)}
          onBlur={() => { setFocused(false); setSlash(null); setMention(null); }}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData?.files ?? []);
            if (files.length && canAttachFiles) {
              e.preventDefault();
              void addFiles(files);
              return;
            }
            const pasted = canAttachFiles && pasteLongTextAsFile
              ? pastedTextAttachment(e.clipboardData?.getData("text/plain") ?? "", attachments)
              : null;
            if (pasted) {
              e.preventDefault();
              setAttachments((prev) => [...prev, pasted]);
            }
          }}
          onKeyDown={(e) => {
            // Backspace at the head of the line removes the skill, not a
            // character: the lede stands where the command was, so that is
            // where deleting it belongs. The text you typed stays.
            if (skillToken && e.key === "Backspace" && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) {
              e.preventDefault();
              changeDraft(draftBody);
              return;
            }
            if (slash !== null && slashMatches.length > 0) {
              const action = slashKeyAction(e.key);
              if (action) {
                e.preventDefault();
                if (action === "next") setSlashIdx((i) => stepSlashIndex(i, 1, slashMatches.length));
                else if (action === "prev") setSlashIdx((i) => stepSlashIndex(i, -1, slashMatches.length));
                else if (action === "accept") acceptSlash(slashIdx);
                else setSlash(null);
                return;
              }
            }
            if (mention !== null && mentionTotal > 0) {
              const action = mentionKeyAction(e.key);
              if (action) {
                e.preventDefault();
                if (action === "next") setMentionIdx((i) => (i + 1) % mentionTotal);
                else if (action === "prev") setMentionIdx((i) => (i - 1 + mentionTotal) % mentionTotal);
                else if (action === "accept") acceptMention(mentionIdx);
                else setMention(null);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={placeholder}
          rows={2}
        />
        </div>

        {blocker && (
          <div className="klide-composer-blocker" role="status">
            {blocker}
            <button type="button" onClick={() => setConnecting(true)}>Connect a model</button>
          </div>
        )}
        <div className="klide-focus-composer-footer">
          <div className="klide-focus-provider-control">
            <FocusAddMenu
              artifactOutput={artifactOutput}
              onArtifactOutputChange={setArtifactOutput}
              workspaceRoot={workspaceRoot}
              mode={agentMode}
              supportsTools={supportsTools}
              providerDelegatesWork={isDelegateProvider(provider)}
              onModeChange={selectAgentMode}
              onAddFile={addFile}
              canAttachFiles={canAttachFiles}
              photoGate={gate}
              onAttachFiles={(files) => void addFiles(files)}
              requireDiffReview={requireDiffReview}
              autoApproveCommands={autoApproveCommands}
              onRequireDiffReviewChange={onRequireDiffReviewChange}
              onAutoApproveCommandsChange={onAutoApproveCommandsChange}
              openFilesRequest={openFilesRequest}
            />
            <InlineMenu
              label="Provider"
              display={providerName(provider)}
              leading={<ProviderLogo id={provider} size={13} />}
              options={agentMenuOptions}
              selected={provider}
              onSelect={(v) => {
                if (typeof v === "string" && !v.startsWith("__heading_")) {
                  onProviderChange(v as ProviderId);
                }
              }}
            />
          </div>

          <div className="klide-focus-model-controls">
            <ModelPicker
              catalogOnly={remoteMachine}
              provider={provider}
              model={model}
              availableModels={models}
              disabled={false}
              onChange={(nextModel) => {
                rememberModelForProvider(provider, nextModel);
                onModelChange(nextModel);
              }}
            />
            {effortLevels.length > (vibeThinking ? 1 : 0) && (
              <InlineMenu
                label={vibeThinking ? `Thinking: ${vibeThinkingLabel(selectedThinking)}` : "Reasoning effort"}
                display={vibeThinking ? vibeThinkingLabel(selectedThinking) : effort ?? "default"}
                leading={vibeThinking ? <VibeThinkingIcon size={15} /> : <EffortBars level={reflectionBarLevel(effort, effortLevels)} size={13} />}
                header={vibeThinking ? undefined : {
                  icon: <EffortBars level={reflectionBarLevel(effort, effortLevels)} />,
                  title: "Reasoning effort",
                  caption: "The levels this model accepts",
                }}
                width={vibeThinking ? 140 : 216}
                options={effortOptionsFor(effortLevels, vibeThinking)}
                menuClassName={vibeThinking ? "klide-vibe-thinking-menu" : undefined}
                selected={vibeThinking ? selectedThinking : effort}
                onSelect={(v) => onEffortChange(v === undefined ? undefined : String(v))}
              />
            )}
            {providerHasContextWindowSetting(provider) ? (
              <InlineMenu
                label="Context window"
                display={contextControlLabel(contextWindow, detectedWindow)}
                header={{
                  icon: <ContextGaugeIcon />,
                  title: "Context window",
                  caption: "Cap the working window Klide asks Ollama for",
                }}
                width={236}
                options={contextCapOptions(detectedWindow)}
                selected={contextWindow}
                onSelect={(v) => onContextWindowChange(typeof v === "number" ? v : undefined)}
              />
            ) : (
              // Not a control: a hosted model's window is fixed by the
              // provider, and a self-hosted server sets its own. Picking a
              // size here used to change the label and nothing else.
              <span
                title={
                  isCustomProvider(provider)
                    ? "Context window — set on the server for a self-hosted endpoint"
                    : "Context window — fixed by the provider for this model"
                }
                style={{
                  display: "flex",
                  alignItems: "center",
                  height: 24,
                  padding: "0 5px",
                  fontSize: 11,
                  fontWeight: 500,
                  color: "var(--fg-dim)",
                  whiteSpace: "nowrap",
                }}
              >
                {contextControlLabel(undefined, detectedWindow)}
              </span>
            )}
            <button
              type="button"
              onClick={submit}
              aria-label="Send task"
              disabled={!canSend}
              className="klide-focus-send"
              data-ready={canSend || undefined}
            >
              <SendIcon size={14} />
            </button>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}

// The Klide symbol's six pebbles, from public/klide-logo-light.svg — drawn
// inline so an SVG filter can press them into the canvas.
const KLIDE_SYMBOL_PATHS = [
  "M289.0 573.0C283.0 573.3 277.2 574.0 271.5 575.0C265.8 576.0 260.4 577.6 254.9 579.0C249.3 580.4 243.7 581.6 238.4 583.6C233.1 585.6 228.1 588.1 223.1 590.9C218.2 593.7 212.9 596.4 208.7 600.3C204.5 604.2 200.7 609.2 197.9 614.1C195.1 619.1 193.0 624.4 192.0 630.0C191.0 635.6 191.3 641.8 192.0 647.5C192.7 653.2 194.2 658.8 196.0 664.1C197.8 669.5 200.3 674.6 203.0 679.6C205.7 684.6 208.7 689.4 212.1 694.1C215.5 698.8 219.6 703.3 223.6 707.6C227.7 712.0 231.8 716.2 236.2 720.2C240.5 724.2 245.1 728.1 249.7 731.7C254.3 735.3 259.0 738.7 263.8 741.8C268.7 745.0 273.5 748.0 278.6 750.6C283.6 753.1 288.8 755.2 294.1 757.1C299.5 759.1 304.8 760.9 310.4 762.0C316.1 763.1 322.1 764.0 327.9 764.0C333.8 764.0 339.7 763.0 345.4 762.0C351.1 761.0 356.7 759.7 362.1 758.0C367.5 756.3 372.8 754.3 377.9 752.0C383.1 749.7 388.1 747.0 392.9 744.0C397.8 741.0 402.4 737.5 407.1 734.0C411.8 730.5 416.6 727.1 420.9 723.1C425.2 719.1 429.5 714.4 433.1 709.9C436.8 705.3 440.2 700.6 443.0 695.6C445.8 690.7 448.2 685.5 450.0 680.2C451.8 674.9 453.5 669.3 454.0 663.5C454.5 657.8 454.2 651.3 453.0 645.6C451.8 640.0 449.7 634.8 446.9 629.9C444.0 624.9 440.1 620.3 436.0 616.0C432.0 611.8 427.2 607.9 422.5 604.5C417.8 601.1 412.8 598.4 407.8 595.8C402.7 593.2 397.5 591.1 392.3 589.0C387.1 586.9 381.9 584.7 376.4 583.0C371.0 581.3 365.3 580.3 359.8 579.0C354.2 577.7 348.8 576.1 343.1 575.1C337.4 574.1 331.6 573.3 325.6 573.0C319.7 572.7 313.4 573.0 307.3 573.0C301.2 573.0 295.0 572.7 289.0 573.0Z",
  "M609.0 441.0C603.2 441.8 598.0 444.0 592.7 446.0C587.4 448.0 582.3 450.3 577.3 453.0C572.3 455.7 567.5 458.9 562.8 462.2C558.0 465.6 553.4 469.2 548.9 473.1C544.4 476.9 539.9 481.1 535.6 485.4C531.4 489.6 527.2 494.1 523.4 498.6C519.6 503.2 516.4 508.0 513.0 512.7C509.6 517.4 506.1 522.0 503.1 526.9C500.1 531.8 497.6 536.8 495.0 541.9C492.4 547.0 490.1 552.1 487.8 557.2C485.4 562.4 483.0 567.5 481.1 572.9C479.3 578.2 477.8 583.7 476.7 589.3C475.5 595.0 474.4 600.8 474.0 606.6C473.6 612.4 473.4 618.4 474.0 624.1C474.6 629.8 475.9 635.6 477.9 640.9C479.9 646.1 482.4 651.5 486.0 655.8C489.6 660.1 494.8 663.9 499.7 666.7C504.6 669.6 510.0 671.5 515.5 673.0C521.0 674.5 526.8 675.5 532.6 676.0C538.4 676.5 544.3 676.3 550.1 676.0C555.9 675.7 561.9 674.9 567.6 674.0C573.4 673.1 579.0 671.9 584.5 670.5C590.0 669.0 595.4 667.2 600.7 665.3C606.0 663.4 611.3 661.4 616.4 659.0C621.6 656.6 626.5 653.8 631.5 651.0C636.4 648.2 641.3 645.3 646.1 641.9C650.8 638.6 655.6 635.1 659.9 631.0C664.1 626.9 668.1 622.2 671.5 617.5C674.8 612.8 677.7 607.9 680.0 602.7C682.3 597.6 683.9 592.1 685.4 586.6C686.9 581.1 688.1 575.5 689.0 569.7C689.9 564.0 690.8 558.1 691.0 552.2C691.2 546.3 690.5 540.2 690.0 534.3C689.5 528.4 689.0 522.5 688.0 516.8C687.0 511.1 685.7 505.5 684.0 500.1C682.3 494.7 680.4 489.3 678.0 484.2C675.6 479.1 672.8 474.2 669.4 469.4C666.1 464.7 662.2 459.7 657.9 455.9C653.5 452.0 648.5 448.9 643.4 446.4C638.4 444.0 633.1 441.9 627.3 441.0C621.6 440.1 614.8 440.2 609.0 441.0Z",
  "M78.0 352.0C72.4 352.8 67.1 355.2 62.1 357.9C57.1 360.6 52.3 364.1 48.0 368.0C43.7 372.0 39.8 376.9 36.4 381.6C33.0 386.3 30.3 391.3 27.7 396.3C25.1 401.3 23.1 406.6 21.0 411.9C18.9 417.1 16.7 422.3 15.2 427.8C13.7 433.3 13.0 439.1 12.0 444.8C11.0 450.5 9.7 456.1 9.0 461.9C8.3 467.7 8.0 473.8 8.0 479.8C8.0 485.8 8.4 491.9 9.0 497.7C9.6 503.6 10.5 509.3 11.9 514.9C13.2 520.4 14.8 525.9 17.0 531.1C19.2 536.3 21.8 541.3 25.1 546.1C28.3 550.8 32.5 555.3 36.6 559.6C40.8 563.9 45.3 568.3 49.9 571.9C54.5 575.5 59.4 578.3 64.3 581.3C69.2 584.3 74.0 587.4 79.0 590.0C84.1 592.6 89.3 594.8 94.6 596.6C100.0 598.5 105.5 599.9 111.1 601.1C116.7 602.3 122.5 603.5 128.2 604.0C134.0 604.5 140.0 604.5 145.8 604.0C151.5 603.5 157.4 602.6 162.8 601.0C168.3 599.4 173.7 597.6 178.5 594.5C183.2 591.5 187.7 587.1 191.3 582.7C194.9 578.2 197.8 573.1 200.1 567.9C202.3 562.8 203.8 557.3 205.0 551.7C206.2 546.0 206.8 540.1 207.0 534.2C207.2 528.3 206.5 522.1 206.0 516.2C205.5 510.3 204.8 504.5 203.8 498.8C202.8 493.1 201.5 487.5 200.0 482.1C198.5 476.6 196.7 471.2 194.9 465.9C193.0 460.5 191.3 455.1 189.0 450.0C186.6 444.8 183.7 439.9 181.0 434.9C178.3 429.9 175.8 424.8 172.9 419.9C170.0 415.0 166.9 410.2 163.5 405.5C160.1 400.8 156.5 396.2 152.7 391.7C148.8 387.1 144.7 382.5 140.4 378.4C136.1 374.3 131.5 370.4 126.8 367.0C122.1 363.6 117.3 360.5 112.1 358.1C107.0 355.8 101.6 354.0 95.9 353.0C90.2 352.0 83.6 351.2 78.0 352.0Z",
  "M594.0 167.0C588.2 167.3 582.4 168.4 576.9 170.0C571.5 171.6 566.2 173.7 561.3 176.7C556.4 179.6 551.3 183.2 547.5 187.5C543.7 191.8 541.2 197.1 538.8 202.2C536.4 207.3 534.3 212.6 533.0 218.2C531.7 223.7 531.2 229.8 531.0 235.7C530.8 241.6 531.5 247.7 532.0 253.6C532.5 259.5 533.0 265.4 534.0 271.1C535.0 276.8 536.5 282.3 538.0 287.8C539.5 293.3 541.2 298.7 543.0 304.0C544.8 309.4 546.8 314.7 548.9 319.9C551.0 325.2 553.0 330.5 555.5 335.5C558.0 340.6 561.0 345.5 564.0 350.3C567.0 355.2 570.3 359.9 573.7 364.7C577.0 369.4 580.3 374.2 584.0 378.7C587.7 383.3 591.8 387.9 596.1 392.1C600.3 396.2 605.0 400.1 609.6 403.6C614.3 407.1 619.0 410.4 624.1 413.0C629.1 415.6 634.3 417.8 639.9 418.9C645.6 420.1 652.1 420.7 657.8 420.0C663.5 419.3 669.0 417.4 674.1 415.0C679.2 412.6 684.2 409.3 688.5 405.5C692.8 401.7 696.5 396.6 700.0 392.0C703.5 387.3 706.8 382.5 709.5 377.5C712.1 372.5 714.0 367.2 716.1 361.9C718.2 356.7 720.3 351.5 722.0 346.0C723.7 340.6 724.9 335.0 726.0 329.4C727.1 323.7 728.1 318.0 728.8 312.2C729.5 306.4 730.0 300.3 730.0 294.4C730.0 288.4 729.5 282.3 729.0 276.4C728.5 270.5 728.2 264.6 727.0 258.9C725.8 253.3 724.2 247.9 722.0 242.7C719.8 237.5 716.9 232.5 713.8 227.8C710.6 223.0 706.9 218.3 702.9 213.9C698.9 209.6 694.2 205.4 689.7 201.7C685.1 197.9 680.3 194.6 675.5 191.5C670.7 188.4 665.8 185.6 660.7 183.0C655.7 180.4 650.5 178.2 645.2 176.2C639.9 174.2 634.6 172.4 629.0 171.0C623.5 169.6 617.8 168.7 611.9 168.0C606.1 167.3 599.8 166.7 594.0 167.0Z",
  "M191.0 95.0C185.1 95.2 179.2 96.0 173.5 97.0C167.8 98.0 162.3 99.6 156.8 101.0C151.3 102.4 145.7 103.8 140.4 105.6C135.0 107.5 129.9 109.8 124.7 112.0C119.5 114.2 114.2 116.3 109.2 119.0C104.2 121.7 99.4 124.9 94.7 128.3C90.0 131.6 85.3 135.2 80.9 139.1C76.5 143.0 71.9 147.1 68.3 151.7C64.8 156.2 62.1 161.4 59.6 166.4C57.0 171.5 54.8 176.7 53.0 182.0C51.2 187.4 50.0 193.0 49.0 198.7C48.0 204.4 47.3 210.3 47.0 216.3C46.7 222.2 46.7 228.6 47.0 234.6C47.3 240.6 48.0 246.4 49.0 252.1C50.0 257.8 51.4 263.4 53.0 268.8C54.6 274.2 56.5 279.6 58.8 284.8C61.1 289.9 63.6 295.0 66.8 299.8C69.9 304.6 73.5 309.6 77.6 313.6C81.8 317.7 86.7 321.3 91.7 324.0C96.7 326.7 101.9 328.8 107.6 330.0C113.2 331.2 119.7 331.5 125.5 331.0C131.3 330.5 136.8 328.8 142.2 327.0C147.6 325.2 152.7 322.8 157.7 320.3C162.8 317.7 167.7 314.7 172.5 311.5C177.2 308.3 181.9 304.7 186.4 301.0C191.0 297.3 195.6 293.3 199.9 289.1C204.2 284.9 208.3 280.4 212.1 275.9C216.0 271.3 219.5 266.7 223.0 262.0C226.5 257.3 229.9 252.6 233.0 247.8C236.1 243.0 239.2 238.1 241.9 233.1C244.5 228.1 246.8 223.0 249.0 217.7C251.2 212.5 253.2 207.3 255.1 201.9C257.0 196.6 258.8 191.2 260.3 185.7C261.8 180.2 263.4 174.6 264.0 168.9C264.6 163.2 264.5 157.2 264.0 151.4C263.5 145.6 262.9 139.6 261.2 134.2C259.5 128.8 257.3 123.4 253.9 118.9C250.5 114.4 245.7 110.2 241.0 107.0C236.4 103.9 231.1 101.6 225.7 99.7C220.4 97.9 214.7 96.8 208.9 96.0C203.1 95.2 196.9 94.8 191.0 95.0Z",
  "M402.0 8.0C396.2 8.4 390.5 9.7 384.9 11.1C379.4 12.4 374.0 14.1 368.8 16.2C363.5 18.3 358.5 20.9 353.5 23.5C348.5 26.2 343.6 29.1 338.8 32.2C334.0 35.4 329.2 38.6 324.6 42.4C320.1 46.1 315.4 50.3 311.4 54.6C307.4 58.9 303.8 63.7 300.6 68.4C297.3 73.2 294.3 78.0 291.9 83.1C289.4 88.2 287.3 93.5 286.0 99.0C284.7 104.6 283.8 110.8 284.0 116.5C284.2 122.3 285.1 128.3 287.0 133.6C288.9 138.9 292.0 143.7 295.4 148.4C298.9 153.1 303.3 157.8 307.7 161.7C312.1 165.6 316.9 168.9 321.8 171.8C326.7 174.7 332.0 176.7 337.1 179.1C342.2 181.5 347.3 184.0 352.5 186.0C357.8 188.0 363.3 189.5 368.8 191.0C374.3 192.5 379.8 193.9 385.4 195.0C391.1 196.1 396.8 197.0 402.7 197.7C408.5 198.3 414.4 198.8 420.4 199.0C426.4 199.2 432.7 199.2 438.7 199.0C444.8 198.8 450.8 198.7 456.6 198.0C462.5 197.3 468.1 196.2 473.7 195.0C479.3 193.8 484.9 192.6 490.4 191.0C495.8 189.4 501.3 187.8 506.4 185.6C511.6 183.3 516.8 180.9 521.4 177.6C526.1 174.2 530.7 170.1 534.3 165.7C537.9 161.3 540.9 156.2 543.0 151.0C545.1 145.8 546.7 140.0 547.0 134.4C547.3 128.7 546.3 122.4 545.0 116.9C543.7 111.3 541.4 106.2 539.0 101.0C536.7 95.9 534.0 90.9 531.0 86.0C528.0 81.2 524.5 76.5 520.9 71.9C517.3 67.3 513.5 62.7 509.4 58.4C505.2 54.1 500.6 50.0 496.1 46.1C491.6 42.3 487.0 38.6 482.3 35.3C477.6 31.9 472.8 28.8 467.8 26.0C462.9 23.2 457.7 20.9 452.6 18.6C447.4 16.2 442.4 13.6 437.0 12.0C431.5 10.4 425.8 9.6 419.9 8.9C414.1 8.3 407.8 7.6 402.0 8.0Z",
];

/** The start stage's backdrop: the mark debossed into the canvas — a shade
 *  darker than the surface, shadowed under its top lip, lit along its bottom
 *  one. Colours come from CSS (`.klide-focus-imprint`), so themes follow. */
function KlideImprint() {
  return (
    <svg className="klide-focus-imprint" viewBox="-17 0 773 773" aria-hidden="true">
      <defs>
        <filter id="klide-focus-imprint-filter" x="-5%" y="-5%" width="110%" height="110%">
          {/* Inner shadow: the shape minus itself shifted down and blurred
              leaves the top inside edge — the lip the light can't reach. */}
          <feGaussianBlur in="SourceAlpha" stdDeviation="7" result="blur" />
          <feOffset in="blur" dy="7" result="shifted" />
          <feComposite in="SourceAlpha" in2="shifted" operator="out" result="topEdge" />
          <feFlood className="klide-focus-imprint-shade" result="shade" />
          <feComposite in="shade" in2="topEdge" operator="in" result="innerShadow" />
          {/* Highlight: a thin crescent just below the shape. */}
          <feOffset in="SourceAlpha" dy="3" result="down" />
          <feComposite in="down" in2="SourceAlpha" operator="out" result="lowLip" />
          <feFlood className="klide-focus-imprint-light" result="light" />
          <feComposite in="light" in2="lowLip" operator="in" result="highlight" />
          <feMerge>
            <feMergeNode in="SourceGraphic" />
            <feMergeNode in="innerShadow" />
            <feMergeNode in="highlight" />
          </feMerge>
        </filter>
      </defs>
      <g filter="url(#klide-focus-imprint-filter)">
        {KLIDE_SYMBOL_PATHS.map((d) => (
          <path key={d.slice(0, 12)} d={d} />
        ))}
      </g>
    </svg>
  );
}

function FocusHome({
  projectName,
  branch,
  onPingGit,
  recent,
  onOpenConversation,
  onSubmit,
  controls,
}: {
  projectName: string | null;
  branch: string | null;
  /** Draw the eye to the git island — the branch in the context strip is the
   *  one thing in there that has somewhere to point. */
  onPingGit: () => void;
  recent: Conversation[];
  onOpenConversation: (convo: Conversation) => void;
  onSubmit: FocusSubmit;
  controls: FocusComposerControls;
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  return (
    <div className="klide-focus-home">
      <div className="klide-focus-rise klide-focus-hero-mark" aria-hidden="true">
        <KlideImprint />
      </div>
      <section className="klide-focus-stage" aria-labelledby="klide-focus-title">
        <h1 id="klide-focus-title" className="klide-focus-rise">
          {projectName ? `What should we build in ${projectName}?` : "What should we build?"}
        </h1>

        {recent.length > 0 ? (
          <div className="klide-focus-rise klide-focus-card-area" data-beat="1">
            <div className="klide-focus-card-label">Continue where you left off</div>
            <div className="klide-focus-card-grid">
              {recent.map((c, index) => (
                <HomeCard
                  key={c.id}
                  title={conversationTitle(c)}
                  sub={relativeTime(c.updatedAt)}
                  model={c.model}
                  provider={c.provider}
                  index={index}
                  onClick={() => onOpenConversation(c)}
                />
              ))}
            </div>
          </div>
        ) : controls.workspaceRoot && !controls.seed ? (
          <TaskStarters root={controls.workspaceRoot} input={inputRef} />
        ) : null}
      </section>

      <FocusComposer
        onOpenConversation={onOpenConversation}
        inputRef={inputRef}
        controls={controls}
        branch={branch}
        onPingGit={onPingGit}
        onSubmit={onSubmit}
      />
    </div>
  );
}

/** What ran a conversation, drawn as one mark. Every mark stands bare on the
 *  card now — a brand logo carries its own shape and color, and the line
 *  glyphs lost their tile too — so `bare` is kept for callers that box marks. */
type ResumeMark = { node: ReactNode; label: string; bare: boolean };

/**
 * The mark for a resumable conversation: `conversationMark`'s precedence (the
 * CLI that ran it, else the model's maker, else the provider that hosted it),
 * plus the arm only a home card needs — Klide's own mark for a conversation
 * saved before the provider was recorded. A run this app drove is
 * still a Klide run, and an empty corner reads as a card that failed to load.
 */
export function resumeMark(
  model: string | null | undefined,
  provider: ProviderId | null | undefined,
): ResumeMark {
  // Steps 1-3 are `conversationMark`, shared with the rail so the same thread
  // does not wear one mark on the home card and none in the tree.
  const mark = conversationMark(model, provider, 24);
  if (mark) return { ...mark, bare: true };
  // Klide's own mark, worn bare like every other brand logo: the app has a
  // logo, and a thread it drove itself should wear that logo rather than a
  // hand-typed initial in a tile.
  return { node: <KlideMark size={22} />, label: KIT_LABEL, bare: true };
}

export function HomeCard({
  title,
  sub,
  icon: StarterIcon,
  current,
  model,
  provider,
  index,
  onClick,
}: {
  title: string;
  /** One quiet line under the title — for a resume card, just when it last
   *  moved. It used to read "3 hours ago · Resume": the middot separated two
   *  facts, and the second one was already said by the card being there. */
  sub: string;
  current?: boolean;
  icon?: (typeof STARTERS)[number]["icon"];
  model?: string | null;
  provider?: ProviderId | null;
  index: number;
  onClick: () => void;
}) {
  const mark = StarterIcon ? { node: <StarterIcon />, label: undefined } : resumeMark(model, provider);

  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={current || undefined}
      className="klide-focus-home-card"
      style={{ "--focus-card-delay": `${index * 35}ms` } as CSSProperties}
    >
      <span className="klide-focus-home-card-icon" title={mark.label} aria-hidden="true">
        {mark.node}
      </span>
      <span className="klide-focus-home-card-title">{title}</span>
      <span className="klide-focus-home-card-sub">{sub}</span>
      {StarterIcon
        ? <CheckIcon size={16} className="klide-focus-starter-check" />
        : <span className="klide-focus-home-card-arrow" aria-hidden="true">↗</span>}
    </button>
  );
}
