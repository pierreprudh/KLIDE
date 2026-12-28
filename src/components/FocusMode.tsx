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
  useEffect(() => {
    setConvos(loadConversations<Conversation>());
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
            className="klide-focus-chat-in"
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
            recent={projectConvos.slice(0, 4)}
            onOpenConversation={openHistoryConversation}
            onSubmit={onSubmit}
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
            <StarterCard key={title} title={title} sub={sub} icon={icon} index={index} current={text === prompt}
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
      <h1 id="klide-focus-title" className="klide-focus-rise">
        {projectName ? `What should we build in ${projectName}?` : "What should we build?"}
      </h1>

      <FocusComposer
        onOpenConversation={onOpenConversation}
        inputRef={inputRef}
        controls={controls}
        branch={branch}
        onPingGit={onPingGit}
        onSubmit={onSubmit}
      />

      {recent.length > 0 ? (
        <section className="klide-focus-rise klide-focus-resume" data-beat="1" aria-labelledby="klide-focus-resume-label">
          <h2 id="klide-focus-resume-label">Continue where you left off</h2>
          {recent.map((c) => {
            const mark = resumeMark(c.model, c.provider);
            return (
              <button key={c.id} type="button" onClick={() => onOpenConversation(c)}>
                <span className="klide-focus-resume-mark" title={mark.label} aria-hidden="true">{mark.node}</span>
                <span className="klide-focus-resume-title">{conversationTitle(c)}</span>
                <span className="klide-focus-resume-time">{relativeTime(c.updatedAt)}</span>
              </button>
            );
          })}
        </section>
      ) : controls.workspaceRoot && !controls.seed ? (
        <TaskStarters root={controls.workspaceRoot} input={inputRef} />
      ) : null}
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

/** One starter prompt under the composer of a project's first task. */
export function StarterCard({ title, sub, icon: Icon, current, index, onClick }: {
  title: string;
  sub: string;
  icon: (typeof STARTERS)[number]["icon"];
  current?: boolean;
  index: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={current || undefined}
      className="klide-focus-home-card"
      style={{ "--focus-card-delay": `${index * 35}ms` } as CSSProperties}
    >
      <span className="klide-focus-home-card-icon" aria-hidden="true"><Icon /></span>
      <span className="klide-focus-home-card-title">{title}</span>
      <span className="klide-focus-home-card-sub">{sub}</span>
      <CheckIcon size={16} className="klide-focus-starter-check" />
    </button>
  );
}
