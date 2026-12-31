import { MissionGateReviews, MissionWorkerTray, parsePlanMissionReceipt } from "./ai/MissionCard";
import { settle, SWITCH_MS } from "./workspace/tabMotion";
import { composerDraftKey, readComposerDraft, useComposerDraft } from "./ai/composerDraft";
import { playSound } from "../sound";
import { ContextDetailFlyout } from "./ai/ContextDetailFlyout";
import { SideQuestionToggle } from "./ai/SideQuestionToggle";
import { isOnScreen, showConversation } from "../runAttention";
import { SubagentTray } from "./ai/SubagentTray";
import { turnSubagents } from "./ai/turnSubagents";
import { SideQuestionText } from "./ai/SideQuestionText";
import { SideQuestionResize } from "./ai/SideQuestionResize";
import "./ai/sideQuestions.css";
import { PARENT_SNAPSHOT, sideQuestionDirective, sideQuestionModel, sideQuestionContext } from "./ai/sideQuestions";
import { useProviderMenu } from "../hooks/useProviderMenu";
import { providerMenuStacks } from "./providerMenuViews";
import { useRemoteRunConnection } from "./ai/useRemoteRunConnection";
import { appendMissionReports } from "./ai/missionReports";
import { MissionLibrary } from "./missionControl/MissionLibrary";
import { listDurableMissionsForCoordinator } from "../agent/durableMissions";
import { assistantPlaceholder } from "./ai/assistantPlaceholder";
import { ObserverConnections } from "./ai/ObserverConnections";
import { TranscriptSkeleton, isHeavyTranscript } from "./ai/TranscriptSkeleton";
import { DelegateGithubWatches, turnGithubWatches } from "./ai/DelegateGithubWatches";
import { ConversationObservers } from "./ai/ConversationObservers";
import { transcriptScreen, transcriptTailStart, transcriptWindowStart, transcriptWindowEnd, TRANSCRIPT_PAGE_TURNS } from "./ai/transcriptWindow";
import { keepReadingPlace, readingPlace, type ReadingPlace } from "./ai/readingPlace";
import { rangeAroundMessage, type ConversationMatch } from "./ai/transcriptNavigation";
import { ConversationSearchBar, type ConversationSearchHandle } from "./ai/ConversationSearchBar";
import { useConversationReveal } from "./ai/useConversationReveal";
import { wakeTurnMode } from "./ai/wake";
import { ArtifactOutputRows, ArtifactOutputSelection } from "./ai/ArtifactOutputPicker";
import { NativePermissionSelector } from "./ai/NativePermissionSelector";
import { launchPermissions, nativePermissionMode } from "../agent/nativePermissions";
import { type ArtifactOutput } from "./ai/artifactOutput";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  startTransition,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import {
  LOCAL_MODEL_CHANGED_EVENT,
  listProviderModels,
  readModelCapabilities,
  readModelPricing,
  readLocalProviderStatus,
  readSubscriptionStatus,
  resolveEyes,
  startLocalProvider,
} from "../ipc/aiProviders";
import { eyesSettingOf, photoGate as photoGateOf, type Eyes } from "./ai/sight";
import {
  reflectionBarLevel,
  reflectionCaption,
  vibeThinkingLabel,
  reflectionLevelWithin,
  sortReflectionLevels,
  storedReflectionLevel,
} from "../reflectionLevels";
import { usePortalMenu } from "../hooks/usePortalMenu";
import { usePresence } from "../hooks/usePresence";
import { useModalFocus } from "../hooks/useModalFocus";
import { Kbd } from "./Kbd";
import { keysFor } from "../shortcuts";
import { errMessage, providerFailureMessage } from "../errors";
import { InlineDiffReview } from "./InlineDiffReview";
import { InlineCommandReview } from "./InlineCommandReview";
import { permissionCard } from "./ai/permissionCard";
import { conversationToConvo, deleteKlideConvo, publishKlideConvo, settleKlideConvo } from "../klideConvos";
import {
  lensItemsForPrompt,
  type ProjectContextMode,
  type ProjectContextSnapshot,
} from "../contextTray";
import { acceptRunCheckpoints, listCheckpoints, readAgentRunEvents, startAgentRun, stopAgentRun, resolveDiff, resolveUserQuestion, resolvePermission, revertRunCheckpoints, setRunCommandPolicy, setRunEditPolicy, getAgentRunState, reattachAgentRun } from "../agent/client";
import { createRunController, settleUnsentTurn, type GateDecision, type RunClient, type RunControllerDeps, type CliSessionRef } from "./ai/runController";
import { resolveSubagent, matchSubagents, type Subagent } from "../agent/subagents";
import { resolveAdvisor } from "../agent/advisor";
import { serviceAdvisorConsult } from "../agent/advisorConsult";
import { disabledToolsFor, toolsForMode } from "../agent/tools";
import { readWorkspaceTextFile, workspacePathExists } from "../workspaceFs";
import { listWorkspaceFiles } from "./ai/workspaceFiles";
import { TodoStrip, type TodoStripSlot } from "./TodoStrip";
import { columnGeometry, fitsColumn, showsVisuals } from "./ai/canvasColumn";

/** The documents a completion produced, as the viewer's rail wants them. */
// The slice of the harness client the run controller drives. One object at
// module scope: the controller is created once per panel and the wire never
// changes under it.
const runClient: RunClient = {
  startAgentRun,
  stopAgentRun,
  reattachAgentRun,
  getAgentRunState,
  readAgentRunEvents,
  resolveDiff,
  resolvePermission,
  resolveUserQuestion,
};

function documentSet(completion: RunCompletion): { path: string; bytes: number }[] {
  return completionDocuments(completion).map((artifact) => ({ path: artifact.path, bytes: artifact.bytes }));
}
import { QuestionCard } from "./ai/QuestionCard";
import {
  CLI_DEFAULT_MODEL,
  defaultModelForProvider,
  isAutoProvider,
  isDelegateProvider,
  isManagedLocalProvider,
  normalizeAgentMode,
  providerName,
} from "../agent/providers";
import { DELEGATE_IDS, isDelegateId } from "../delegates";
import { tailCliSession } from "../runs";
import { runMessagesToMsgs } from "./ai/replayConversation";
import { isCustomProvider } from "../customProviders";
import type {
  AgentAttachment as Attachment,
  AgentMode,
  ProviderId,
  RemovedMessage,
  StartAgentRunInput,
} from "../agent/types";
import { enabledRunSkills, enabledSkillsPrompt, enabledSkillsPromptParts, skillFolderOf, type Skill } from "../skills";

import { KIT_NAME, KIT_ROLE } from "../agent/kit";
import { KlideMark, ProviderLogo, AssistantPlaceholderLoader, DotGridLoader } from "./ai/icons";
import { StackSideMenu } from "./ai/StackSideMenu";
import { ConnectorsMenu } from "./lazySurfaces";
import { formatClock, formatDayStamp } from "../time";
import { stampBefore } from "./ai/turnStamps";
import { WorkingRow } from "./ai/WorkingRow";
import { AttachIcon, CloseIcon, CompactIcon, CopyIcon, ExpandIcon, MemoryIcon, MissionWorkflowIcon, SparkleIcon, VibeThinkingIcon } from "../icons";
import { FileTypeIcon } from "./fileMarks";
import { DelegateLoginModal, DelegateTerminalSurface, MoveToMachine, RemoteRunChanges } from "./lazySurfaces";
import { createListenerScope, listen } from "../tauriEvents";
import { PreviewBinding, PreviewMark, useConversationPreview } from "./design/PreviewHost";
import { useAppRunning } from "./design/appRunning";
import { glidePreview } from "./design/previewGlide";
import { inspectPreview } from "./design/previewInspection";
import type { PreviewInspection } from "../ipc/design";
import type { PreviewRequest } from "./design/previewTabs";
import { promoteDesignOpener, registerDesignOpener } from "../designNavigation";
import { designDockWidth, isInterfaceConversation } from "./design/designReview";
import { PendingInboxRow, delegationThinking, renderMessageBody, CompactionRow, ToolRunRow, ThinkingBlock, extractThinking, RunInterruptedRow, RunFailedRow, MessageMeta, WorkingSince } from "./ai/ChatMessage";
import { CompletionCard } from "./ai/CompletionCard";
import { VisualIsland } from "./ai/VisualIsland";
import { renderPlainLinks, visualBlocksOf } from "./markdown";
import { completionDocuments, latestReviewCompletion, type RunCompletion } from "../agent/completion";
import { groupToolRuns, missionPlanningRows, pairToolResults, questionVerdicts, toolRunLabel, turnsAfterQuestions } from "./ai/toolRuns";
import { runFailurePresentation } from "./ai/runFailurePresentation";
import { historyBefore, withCarriedHistory } from "./ai/carriedHistory";
import { responseStats } from "./ai/responseCost";
import { LiveWork } from "./ai/LiveWork";
import type { AttachedResult } from "./ai/ChatMessage";
import { MessageActions } from "./ai/MessageActions";
import { ConversationHistory } from "./ai/ConversationHistory";
import { mayActivateModel } from "./ai/modelActivationPolicy";
import {
  forgetsRememberedModel,
  hostModelAdoption,
  hostPairAdoption,
  offlineModelFallback,
  unavailableModelFallback,
} from "./ai/modelSelection";
import { modificationAcceptanceMode } from "./ai/panelHost";
import { ModelPicker } from "./ai/ModelPicker";
import { inboxPresentation, remoteQuestionBlock, remoteQuestionHint, parseDeliveryReason, peerName, useCoordinationInbox } from "./ai/coordinationPeers";
import { AgentActivity } from "./ai/AgentActivity";
import { approveMachineQuestion, reviewEnvelope } from "../agent/coordination";
import { favModelsFor } from "../favModels";
import { forgetModelForProvider, isForeignModelFor, rememberedModelForProvider, storedModelForProvider, switchModelForProvider } from "./ai/rememberedModel";
import { agentPickForConversation, routedModelString } from "../agent/harnessSource";
import { readHarnessSourceSupport } from "../ipc/hermes";
import { conversationMark } from "../modelIdentity";
import { runSettings, systemPromptFor, type PromptContext } from "./ai/runRequest";
import { admitMessage, assembleTurn, readSource, type TurnSource } from "./ai/turnAssembly";
import { ATTACH_ACCEPT, pastedTextAttachment, stageFiles, stagedImageBytes } from "./ai/attachments";
import { extractPdfText } from "../ipc/pdf";
import { AttachmentCard, AttachmentTray } from "./ai/AttachmentTray";
import { useCliSlashCommands, withCliCommands } from "./ai/cliSlashCommands";
import { CliConfigCard } from "./ai/CliConfigCard";
import { CiFailureCard } from "./ai/CiFailureCard";
import { MentionCard } from "./ai/MentionCard";
import { parseMentionTurn } from "../agent/klideBotLook";
import { parseCiWatchPrompt } from "../agent/ciWatchPrompt";
import { parseConfigUsage } from "./ai/cliConfig";
import { SlashMenu } from "./ai/SlashMenu";
import { MentionMenu } from "./ai/MentionMenu";
import { EditorContextRow, SentEditorContext } from "./ai/EditorContextRow";
import { editorAttachments, isEditorAttachment, spendSelection, takePinnedSelection, terminalReference, usePinnedSelection } from "../editorContext";
import { mentionKeyAction, mentionQueryAt, type MentionQuery } from "./ai/mentions";
import { SkillTokenLede } from "./ai/SkillTokenLede";
import { draftSpans, joinSkillToken, skillTokenCaret, skillTokenOf, splitSkillToken } from "./ai/skillToken";
import { ComposerHighlight } from "./ai/ComposerHighlight";
import { skillLedes, useSkillAppearances } from "../skillAppearance";
import { EXPLAIN_PREFIX, GOAL_PREFIX, MISSION_PREFIX, SLASH_PROMPTS, replaceSlashWord, slashKeyAction, slashQueryAt, stepSlashIndex, type SlashQuery } from "./ai/slashCommands";
import { builtinSlashCommands, composeSlashMenu, loadAgentMode, modePeekText, saveAgentMode, workModeFor } from "./ai/composerCommands";
import { navigatePromptHistory, promptHistoryEntries } from "./ai/promptHistory";
import { summarizeAndHandoff, generateMemoryLessons, detectAndGenerateSkill } from "./ai/summarize";
import { proposeFromConversation, subscribeMemoryChanged, writeMemory } from "../memory";
import { shouldReadoptConversation } from "./ai/leavingRun";
import { extractAssistantText } from "../agent/foldEvents";
import {
  applyConversationSessionTransition,
  conversationSessionReducer,
  carriedInto,
  displayedConversationBranch,
  persistConversationSessionBinding,
  restoreConversationSession,
  snapshotConversationSession,
  type ConversationSessionAction,
  type ConversationRunActivity,
} from "./ai/conversationSession";
import { buildRunHandoff, type HandoffSummary } from "../agentHandoff";
import {
  CONVERSATIONS_CHANGED_EVENT,
  CONVERSATION_DELETED_EVENT,
  forgetStoredConversation,
  type ConversationDeletedDetail,
  deriveTitle,
  loadConversations,
  persistConversation,
  suggestConversationTitle,
} from "./ai/storedConversations";
import { namingRequestFor } from "./ai/conversationNaming";
import {
  genId,
  estimateTokens,
  countMessageTokens,
  fuzzyFiles,
} from "./ai/utils";

import type { Msg, QueuedTurn, Conversation } from "./ai/types";
import { MODE_CHOICES, effectiveMode as effectiveModeFor, goalPolicyOf, nextGoalPolicy } from "./ai/autonomyLadder";
import {
  canCompactConversation,
  computeContextBudget,
  contextTone as contextToneFor,
  lastCompactionIndex,
  COMPACT_OFFER_RATIO,
  conversationTokens,
} from "./ai/contextBudget";
import { TweenedNumber } from "./ai/TweenedNumber";
import {
  contextSizeLabel,
  providerHasContextWindowSetting,
  resolveGaugeWindow,
} from "./ai/contextWindow";
import { Z } from "../zLayers";
import { notify } from "../toast";
import { delegateSessionId, stopDelegatePty, writeDelegatePty } from "../ipc/delegatePty";
import { cancelConversationMachineRequest, conversationMachine, conversationMachineIsNative, refreshConversationMachines, requestConversationMachine, requestedConversationMachine, subscribeConversationMachines } from "../conversationMachines";
import type { MachineChoice } from "../machineChoice";
import { THIS_MAC, isRemoteProvider } from "../ipc/machines";
import { openSettingsSection } from "../settingsNavigation";
import { initialsOf, useUserInfo } from "../hooks/useUserInfo";
import { SETTINGS, useSetting } from "../settingsStore";
import { GAP } from "../gap";

function LocalServerStartingRow({ providerLabel, centered = false }: { providerLabel: string; centered?: boolean }) {
  const hairline = (
    <span
      aria-hidden="true"
      style={{
        height: 1,
        flex: "1 1 44px",
        minWidth: centered ? 42 : 28,
        maxWidth: centered ? 96 : 72,
        background: "color-mix(in srgb, var(--border) 82%, transparent)",
      }}
    />
  );
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        width: "100%",
        maxWidth: centered ? "min(520px, 86%)" : "min(520px, 100%)",
        color: "var(--fg-subtle)",
      }}
    >
      {hairline}
      <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0, flexShrink: 0 }}>
        <DotGridLoader size={11} label={`Starting ${providerLabel}`} />
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11.5, color: "var(--fg-strong)", fontWeight: 500, flexShrink: 0 }}>
          Starting {providerLabel}
        </span>
      </span>
      <span style={{ fontFamily: "var(--font-mono)", fontSize: 11.5, color: "var(--fg-subtle)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        local server…
      </span>
      {hairline}
    </div>
  );
}

/**
 * Who asked — the other half of a discussion. It sits against the user's turn
 * the way a response mark sits against the model's, in the same 22px box, so
 * the thread reads as two participants talking rather than a stack of answers
 * with a single logo down one edge.
 *
 * The GitHub picture when there is one, initials when there isn't, and quiet
 * either way: this mark identifies a speaker, it never competes with the
 * message it belongs to.
 */
const AskerMark = memo(function AskerMark({
  username,
  avatarUrl,
}: {
  username: string;
  avatarUrl: string;
}) {
  return (
    <div
      aria-hidden="true"
      title={username || undefined}
      style={{
        position: "relative",
        flexShrink: 0,
        width: 22,
        height: 22,
        marginTop: 1,
        overflow: "hidden",
        borderRadius: "50%",
        display: "grid",
        placeItems: "center",
        background: "var(--bg-hover)",
        border: "var(--hairline)",
        color: "var(--fg-subtle)",
        fontFamily: "var(--font-ui)",
        fontSize: 11,
        fontWeight: 600,
        letterSpacing: "0.01em",
        userSelect: "none",
      }}
    >
      {username ? initialsOf(username) : ""}
      {avatarUrl ? (
        <img
          src={avatarUrl}
          alt=""
          onError={(event) => { event.currentTarget.style.display = "none"; }}
          style={{ position: "absolute", inset: 0, width: "100%", height: "100%", borderRadius: "inherit", objectFit: "cover" }}
        />
      ) : null}
    </div>
  );
});

type AiHarnessSettings = {
  chatPrompt?: string;
  planPrompt?: string;
  goalPrompt?: string;
  toolOverrides?: Record<string, boolean>;
  contextWindows?: Record<string, number>;
  effortBudgets?: Record<string, number>;
  reflectionLevels?: Record<string, string>;
  maxParallelTools?: number;
  maxTurns?: number;
  commandTimeoutSecs?: number;
  runCostCapUsd?: number;
  testAfterEditCommand?: string;
  serverConcurrency?: number;
  autoMemoryOnRunDone?: boolean;
  advisorProvider?: string;
  advisorModel?: string;
  eyesProvider?: string;
  eyesModel?: string;
  nameConversations?: boolean;
  namingProvider?: string;
  namingModel?: string;
};


type ReflectionOption = {
  value: string | undefined;
  label: string;
  level: number;
  desc: string;
};

type Props = {
  sideQuestion?: { parentId: string; getContext: () => Msg[]; onActivityChange?: (activity: { parentId: string; active: boolean; hasContent: boolean }) => void };
  workspaceRoot: string | null;
  /** Set when this panel is pinned to a git worktree (its runs work an
   *  isolated branch, not the main checkout). Shown under the composer so the
   *  user can tell which panel writes where. Undefined → main workspace. */
  worktreeName?: string;
  /** Current branch of the open Workspace. Hidden for worktree-pinned panels,
   *  whose more specific location label takes precedence. */
  workspaceBranch?: string | null;
  /** An agent wrote this file, or an undo did, in the panel's own folder. */
  onFileWritten?: (path: string) => void;
  onWorkspaceChanged?: () => void;
  /** Open this run's file changes in the workbench's docked Artifact
   *  Inspector (same review surface as Mission Control). Wired only on
   *  surfaces that dock one; without it the "N files changed" row is
   *  plain text. */
  onReviewChanges?: (info: { runId: string; title: string; path?: string }) => void;
  /** Open a document a run produced — the inspector for text, the machine's
   *  own app for a deck or a PDF. The host owns that choice. */
  /** Open one produced document. The whole set travels with it: the viewer
   *  puts the run's documents in a rail, so it needs the siblings of the row
   *  that was clicked, not only the row. */
  onOpenArtifact?: (info: { runId: string; path: string; documents: { path: string; bytes: number }[] }) => void;
  /** A picture of a produced document, when the host can make one. */
  onPreviewArtifact?: (path: string) => Promise<string | null>;
  onDocumentReferences?: (references: {path: string; workspaceRoot: string; bytes: number}[]) => void;
  composerInsertion?: { id: number; text: string };
  onComposerInsertionConsumed?: () => void;
  visible: boolean;
  width: number;
  fill?: boolean;
  /**
   * Stable identity for this panel (provider/model prefs are keyed by it).
   * When the workbench view is unmounted (user switches to Settings /
   * Mission Control) the AiPanel unmounts with it. On remount Conversation
   * Session restores the Conversation this panel was showing from the durable
   * panel binding. The explicit new-chat action rotates that identity.
   */
  panelId?: string;
  model: string;
  onModelChange: (model: string) => void;
  availableModels: string[];
  onAvailableModelsChange: (models: string[]) => void;
  apiKeyVersion?: number;
  requireDiffReview: boolean;
  onRequireDiffReviewChange?: (enabled: boolean) => void;
  /** The full-auto rung's command half: shell commands run without a
   *  permission prompt. Per-conversation and never persisted. */
  autoApproveCommands?: boolean;
  onAutoApproveCommandsChange?: (enabled: boolean) => void;
  /** Open a proposed/applied edit as a full side-by-side diff in the editor. */
  onOpenDiff?: (edit: { path: string; oldContent: string; newContent: string; isCreate: boolean }) => void;
  stopAfterRejection: boolean;
  skills: Skill[];
  projectContext?: ProjectContextSnapshot | null;
  harnessSettings?: AiHarnessSettings;
  onDuplicate?: (snapshot: { provider: ProviderId; model: string }) => void;
  /** Take this conversation to Focus's canvas — offered where the panel is
   *  not Focus's own. The host resumes it there by id once it is saved. */
  onOpenInFocus?: (conversationId: string) => void;
  onForkConversationInWorktree?: (conversation: Conversation, baseRoot: string | null) => void;
  /** Open (or raise) another conversation this thread is talking to — the
   *  peer link's card offers the peer thread as a link. Same landing as a
   *  click in the rail's conversation tree. */
  onOpenPeerConversation?: (conversationId: string) => void;
  /** A worker child is a Run, not a conversation: its arrow opens Mission
   *  Control on that row. */
  onOpenRunInMissionControl?: (runId: string) => void;
  /** Kit's `open_cli_session` verified a Claude Code / Codex / OpenCode / omp
   *  session; the host opens it in a new conversation beside this one. */
  onOpenCliSession?: (session: CliSessionRef) => void;
  /** The host's Provider for this panel. Live, like `model` — surfaces outside
   *  the panel (the Focus hero) edit the pair, and the two must move together
   *  or a run goes out with a model the Provider doesn't serve. Absent means
   *  "the panel's own session owns it". */
  provider?: ProviderId;
  onProviderChange?: (provider: ProviderId) => void;
  /** Open Settings on one section. The provider menu's keyless rows use it to
   *  send you to "api" (API keys) instead of offering a provider that can't
   *  run. */
  onOpenSettingsSection?: (section: string) => void;
  onClose?: () => void;
  resumeConversation?: Conversation | null;
  onResumeConsumed?: () => void;
  /** When set on first mount, the panel starts pinned to this delegate
   *  provider (claude-code / codex / opencode). Used by Mission Control's
   *  "Resume in {CLI}" / "Open in {CLI}" handoffs to land the user in a
   *  TUI surface that's the natural home for an agent session. */
  initialProvider?: ProviderId;
  /** Bind this panel to an existing conversation id instead of minting a fresh
   *  one. Used by Mission Control's "Reattach" on a *live* delegate session: it
   *  makes `DelegateTerminalSurface`'s `sessionId` (`{convoId}:{provider}`)
   *  match the still-running PTY, so `delegate_pty_spawn` no-ops and the
   *  scrollback replays — a true reconnect, not a fresh `--resume`. */
  initialConversationId?: string | null;
  /** Pass-through to DelegateTerminalSurface so the TUI continues the
   *  named session instead of starting a fresh one. */
  initialResumeSessionId?: string | null;
  /** First prompt pre-baked into the TUI's spawn — used for Klide handoff. */
  initialTask?: string | null;
  /** Open on a new Conversation identity instead of restoring what this panel
   *  last held. Set by a handoff, which names a Provider and no conversation:
   *  on a panel a one-slot surface is reusing, the durable binding would
   *  otherwise outrank the handoff and the CLI session would never appear. */
  initialStartFresh?: boolean;
  /** A message to send through the normal composer path as soon as the panel
   *  is ready — the Focus home's hero composer hands its text over with this.
   *  Starts a fresh conversation first if the restored session already has
   *  messages (the hero composer always means "new chat"). */
  initialMessage?: string | null;
  /** The Remote machine the Focus start stage chose for that first message
   *  (`src/ipc/machines.ts`). Set, the new conversation is placed there and
   *  opens a native streaming Run on the machine instead of a local
   *  turn. Null or absent: this Mac. */
  hostMachine?: string | null;
  /** Photos/documents staged beside that first message on the Focus start
   *  stage. They ride the same handoff so the opening turn carries what was
   *  dropped there — the panel doesn't re-read them from anywhere. */
  initialAttachments?: Attachment[] | null;
  /** The mode that first turn runs in, when the start stage's command chose
   *  one (`/init` edits → goal, `/interview` reads → plan). Null means the
   *  panel's own mode setting, as for any typed task. */
  initialMode?: AgentMode | null;
  onInitialMessageConsumed?: () => void;
  /** The host's "start over". When set, `/clear` leaves through it instead of
   *  emptying the conversation in place — Focus has one launching screen,
   *  the start stage, and that is where a cleared conversation must land. */
  onNewChat?: () => void;
  /** A message to send into the CURRENT conversation as a follow-up turn —
   *  the race "ask both" composer fans one text out to every racer's panel
   *  with this. Unlike `initialMessage` it never starts a new chat, and the
   *  turn queues behind an externally-started run that's still streaming.
   *  `nonce` distinguishes repeat sends of the same text. */
  followUpMessage?: { text: string; nonce: number } | null;
  onFollowUpConsumed?: () => void;
  /** Set only while this panel belongs to a watched race with 2+ racers:
   *  hovering the send button reveals a "Send to both" action that fans the
   *  composed text out to every racer (the host routes it back through
   *  `followUpMessage`, including to this panel). */
  onSendToRace?: (text: string) => void;
  /** "focus" restyles the same surface for the fullscreen Focus screen: the
   *  transcript and composer sit in a centered ~760px reading column with
   *  roomier padding. Logic is identical — this is a design variant only. */
  variant?: "panel" | "focus";
  /** Called once after the panel has consumed the initial* props (typically
   *  the App-level spawn queue entry). */
  onInitialConsumed?: () => void;
  /** Called when a memory entry is written from this panel (via the
   *  "Summarize" header action). The host uses it to bump the sidebar's
   *  refresh key + show a notice. */
  onMemoryWritten?: (entry: { relPath: string; title: string }) => void;
  /** Open the Memory modal (to its drafts) — used by the "review draft"
   *  pencil under the last reply once an auto-draft is ready. */
  onOpenMemory?: () => void;
  /** Called when a skill is generated from this panel (via the
   *  "Save as skill" header action). The host uses it to reload the
   *  filesystem-skill list. */
  onSkillGenerated?: (skill: { relPath: string; name: string }) => void;
};

const ACTIONS_MENU_WIDTH = 218;

const menuActionIconStyle: CSSProperties = {
  width: 18,
  display: "grid",
  placeItems: "center",
  flexShrink: 0,
};

function menuActionStyle(disabled: boolean): CSSProperties {
  return {
    width: "100%",
    height: 30,
    display: "flex",
    alignItems: "center",
    gap: 8,
    padding: "0 8px",
    border: "none",
    borderRadius: "var(--radius-sm)",
    background: "transparent",
    color: disabled ? "var(--fg-dim)" : "var(--fg-strong)",
    font: "inherit",
    fontSize: 12,
    textAlign: "left",
    cursor: "default",
    opacity: disabled ? 0.58 : 1,
  };
}

function formatContextTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return Math.round(tokens).toLocaleString();
}
// The gauge's numbers tween while a turn streams, so each formatter rounds
// an in-flight value the same way it rounds a settled one.
const formatWholeTokens = (n: number) => Math.round(n).toLocaleString();
const formatPercentWhole = (n: number) => String(Math.round(n));
const formatPercentRow = (pct: number) => pct.toFixed(pct >= 10 || pct < 0.05 ? 0 : 1);

const REFLECTION_BAR_HEIGHTS = [4, 7, 10, 13];
const XHIGH_BAR_INDEX = REFLECTION_BAR_HEIGHTS.length - 1;

function ReflectionBars({ level, size = "compact" }: { level: number; size?: "compact" | "menu" }) {
  const isAuto = level === 0;
  const isXhigh = level > REFLECTION_BAR_HEIGHTS.length;
  const activeCount = isAuto ? 0 : Math.min(level, REFLECTION_BAR_HEIGHTS.length);
  const barWidth = 2;
  const gap = 2;
  return (
    <span
      aria-hidden="true"
      style={{
        height: size === "menu" ? 15 : 14,
        display: "inline-flex",
        alignItems: "end",
        gap,
        flexShrink: 0,
      }}
    >
      {REFLECTION_BAR_HEIGHTS.map((height, idx) => {
        const active = isAuto || idx < activeCount;
        const isTip = isXhigh && idx === XHIGH_BAR_INDEX;
        return (
          <span
            key={idx}
            style={{
              width: barWidth,
              height,
              borderRadius: 1,
              background: isTip
                ? "var(--accent)"
                : active
                  ? "var(--fg)"
                  : "var(--border-strong)",
              opacity: isAuto ? 0.35 : active ? 0.88 : 0.32,
            }}
          />
        );
      })}
    </span>
  );
}

// One-time migration, v2 (2026-07): delegate CLIs used to force a --model on
// every spawn, and Klide itself auto-wrote models into storage (the old
// "clobber to list head" effect picked dated ids like
// "claude-sonnet-4-6-20251114" without the user ever touching the picker —
// which is why v1's exact-match against the seed missed). No stored delegate
// model predating the sentinel can be trusted as a deliberate pick, so reset
// them ALL to "default" once. A model picked after this sticks: the flag
// never lets this run again.
(() => {
  const FLAG = "klide.model.delegate-default-migrated-v2";
  if (localStorage.getItem(FLAG)) return;
  const delegates: readonly string[] = DELEGATE_IDS;
  for (const id of delegates) {
    if (localStorage.getItem(`klide.model.${id}`)) {
      localStorage.setItem(`klide.model.${id}`, CLI_DEFAULT_MODEL);
    }
  }
  // Panels persist their own provider+model in the layout store — reset
  // those too, or a saved Claude Code panel would keep its seeded model.
  try {
    const raw = localStorage.getItem("klide-panel-layouts");
    if (raw) {
      const layouts = JSON.parse(raw) as Record<string, { ai?: { provider?: string; model?: string }[] }>;
      for (const layout of Object.values(layouts)) {
        for (const panel of layout?.ai ?? []) {
          if (panel.provider && delegates.includes(panel.provider) && panel.model) {
            panel.model = CLI_DEFAULT_MODEL;
          }
        }
      }
      localStorage.setItem("klide-panel-layouts", JSON.stringify(layouts));
    }
  } catch {
    // Malformed store — the layout loader tolerates it; so do we.
  }
  localStorage.setItem(FLAG, "1");
})();

type ModelInspection = {
  supportsTools: boolean;
  /** The efforts this pair accepts, weakest first — Rust reads the Codex CLI's
   *  own manifest for a Codex run, so the sets differ per model. Empty means
   *  no dial, which is what `supportsReflection` now says. */
  reflectionLevels: string[];
  defaultReasoningLevel?: string;
  supportsReflection: boolean;
  supportsVision: boolean;
  /** The trained window, or `null` when nobody published one — the gauge
   *  then reads "—" and the send path skips the pre-send compaction check
   *  rather than measuring against a number nobody stands behind. */
  contextLimit: number | null;
  maxOutputTokens?: number | null;
};

/**
 * Model metadata is one answer from Rust (`model_capabilities`), asked for as
 * one unit. Ollama's reflection fallback is not just metadata: it can issue a
 * tiny probe chat, which loads a cold model. Passing the flag through lets a
 * resumed transcript remain a passive reader until send() explicitly
 * activates it. An unreachable provider yields the conservative answer.
 */
async function inspectModelForRun(
  provider: ProviderId,
  model: string,
  allowActivationProbe = true,
): Promise<ModelInspection> {
  try {
    const caps = await readModelCapabilities(provider, model, allowActivationProbe);
    const reflectionLevels = sortReflectionLevels(caps.reasoningLevels);
    return {
      supportsTools: caps.supportsTools,
      reflectionLevels,
      defaultReasoningLevel: caps.defaultReasoningLevel,
      supportsReflection: reflectionLevels.length > 0,
      supportsVision: caps.supportsVision,
      contextLimit: caps.contextWindow !== null && caps.contextWindow > 0 ? caps.contextWindow : null,
      maxOutputTokens: caps.maxOutputTokens ?? null,
    };
  } catch {
    return {
      supportsTools: !isManagedLocalProvider(provider),
      reflectionLevels: [],
      supportsReflection: false,
      supportsVision: false,
      contextLimit: null,
    };
  }
}

export function AiPanel({
  workspaceRoot,
  worktreeName,
  workspaceBranch,
  sideQuestion,
  onFileWritten,
  onWorkspaceChanged,
  onReviewChanges,
  onOpenArtifact,
  composerInsertion,
  onComposerInsertionConsumed,
  onPreviewArtifact,
  onDocumentReferences,
  visible,
  width,
  fill,
  panelId,
  model: hostModel,
  onModelChange,
  availableModels,
  onAvailableModelsChange,
  apiKeyVersion = 0,
  requireDiffReview,
  onRequireDiffReviewChange,
  autoApproveCommands = false,
  onAutoApproveCommandsChange,
  onOpenDiff,
  stopAfterRejection,
  skills,
  projectContext,
  harnessSettings,
  onDuplicate,
  onOpenInFocus,
  onForkConversationInWorktree,
  onOpenPeerConversation,
  onOpenRunInMissionControl,
  onOpenCliSession,
  provider: hostProvider,
  onProviderChange,
  onOpenSettingsSection,
  onClose,
  resumeConversation,
  onResumeConsumed,
  initialProvider,
  initialConversationId,
  initialResumeSessionId,
  initialTask,
  initialStartFresh,
  onInitialConsumed,
  initialMessage,
  hostMachine,
  initialAttachments,
  initialMode,
  onInitialMessageConsumed,
  onNewChat,
  followUpMessage,
  onFollowUpConsumed,
  onSendToRace,
  variant = "panel",
  onMemoryWritten,
  onOpenMemory,
  onSkillGenerated,
}: Props) {
  const requestedProviderRef = useRef<ProviderId>(
    initialProvider ??
      (panelId
        ? (localStorage.getItem(`klide.provider.${panelId}`) as ProviderId | null)
        : null) ??
      (localStorage.getItem("klide.provider") as ProviderId | null) ??
      "ollama",
  );
  const [conversationSession, dispatchConversationSession] = useReducer(
    conversationSessionReducer,
    undefined,
    () =>
      restoreConversationSession({
        sideQuestionOf: sideQuestion?.parentId,
        panelId,
        initialConversationId,
        provider: requestedProviderRef.current,
        model: hostModel,
        workspaceRoot,
        workspaceBranch,
        // The Focus hero is a new-task surface. Its first message must start
        // from the Provider/model displayed in that composer, never from this
        // panel's previous durable binding (which may belong to OpenRouter).
        // A handoff says the same thing for the same reason.
        startFresh: !!initialMessage?.trim() || !!initialStartFresh,
      }),
  );
  // Async Run callbacks need the latest identity even before React commits the
  // reducer update. This ref and the message ref are advanced synchronously by
  // the one transition function below.
  const conversationSessionRef = useRef(conversationSession);
  const msgsRef = useRef<Msg[]>(conversationSession.messages);
  // The conversation Klide last started a Run in — once it has, a CLI
  // session carried in from a terminal is no longer followed (below).
  const klideRanForRef = useRef<string | null>(null);
  /** Set below, where the transcript is. Every way out of a conversation comes
   *  through here, while it is still the one on screen. */
  const keepPlace = useRef<() => void>(() => {});
  function transitionConversation(action: ConversationSessionAction) {
    // The apply carries the durable panel-binding write for identity-changing
    // transitions; the pure reducer below only mirrors the same action into
    // React state. Never persist the binding by hand next to a call site.
    const next = applyConversationSessionTransition(
      conversationSessionRef.current,
      action,
      panelId,
    );
    if (next.conversationId !== conversationSessionRef.current.conversationId) keepPlace.current();
    conversationSessionRef.current = next;
    msgsRef.current = next.messages;
    if (action.type === "run-started") klideRanForRef.current = next.conversationId;
    dispatchConversationSession(action);
    return next;
  }
  function setMsgs(messages: Msg[]) {
    transitionConversation({ type: "messages-replaced", messages });
  }
  function startConversationRun(
    activity: ConversationRunActivity = null,
    dispatched?: { provider: ProviderId; model: string },
  ) {
    transitionConversation({
      type: "run-started",
      activity,
      provider: dispatched?.provider,
      model: dispatched?.model,
    });
  }
  function resolveConversationOrigin(pair: { provider: ProviderId; model: string }) {
    transitionConversation({ type: "origin-resolved", ...pair });
  }
  function recordAcceptedTurn(turn: QueuedTurn, rewind?: RemovedMessage[]) {
    // Rust has accepted the Run, stored its retrieval archive and recorded
    // where the past ends. A failed start keeps both pending for the next.
    const { carriedHistory, rewind: pending } = conversationSessionRef.current;
    if (carriedHistory != null || pending?.length) {
      transitionConversation({ type: "turn-accepted", messageId: turn.clientId, rewind });
    }
  }
  function settleConversationRun() {
    transitionConversation({ type: "run-settled" });
  }
  const currentId = conversationSession.conversationId;
  // What the Delegate terminal is spawned with from a handoff — the CLI
  // session to resume and the task to start on — latched for the conversation
  // the panel opened on. The host clears the handoff props as soon as the
  // panel mounts (`onInitialConsumed`); passing them through live would re-run
  // the terminal's attach before its first spawn left, and the spawn that did
  // go out had no session id, so "Resume in OpenCode" opened a new session.
  const handoffSpawnRef = useRef<{ conversationId: string; resumeSessionId: string | null; task: string | null } | null>(null);
  if (handoffSpawnRef.current === null) {
    handoffSpawnRef.current = {
      conversationId: currentId,
      resumeSessionId: initialResumeSessionId ?? null,
      task: initialTask ?? null,
    };
  }
  const handoffSpawn = handoffSpawnRef.current.conversationId === currentId ? handoffSpawnRef.current : null;
  // While this panel shows a conversation, that conversation's cards are on
  // screen: an approval it raises needs no toast (src/runAttention.ts).
  useEffect(() => {
    if (!visible || !currentId) return;
    return showConversation(currentId);
  }, [visible, currentId]);
  const sideQuestionParent = sideQuestion?.parentId ?? conversationSession.sideQuestionOf;
  const [btw, setBtw] = useState<{ parentId: string; open: boolean; provider: ProviderId; model: string; question: { text: string; nonce: number } | null } | null>(null);
  const [btwModels, setBtwModels] = useState<string[]>([]);
  const [btwActivity, setBtwActivity] = useState<{ parentId: string; active: boolean; hasContent: boolean } | null>(null);
  function openSideQuestion(question = "") {
    if (sideQuestionParent) return;
    const saved = loadConversations<Conversation>().find(conversation => conversation.sideQuestionOf === currentId);
    const selection = sideQuestionModel(saved?.provider ?? provider, saved?.model ?? model);
    setBtw(previous => ({
      ...(previous?.parentId === currentId ? previous : { ...selection, parentId: currentId }),
      open: true, question: question ? { text: question, nonce: Date.now() } : null,
    }));
  }
  /** Close the pane and hand the keyboard back to the main composer. */
  function closeSideQuestion() {
    setBtw(value => value && { ...value, open: false });
    requestAnimationFrame(() => taRef.current?.focus());
  }
  const msgs = conversationSession.messages;
  const provider = conversationSession.provider;
  const [nativePermissions, setNativePermissions] = useSetting(SETTINGS.nativePermissions);
  const selectedNativePermission = nativePermissionMode(provider, nativePermissions[provider]);
  // What the next turn launches with, and what a live Run is told when it
  // changes: KLIDE's Full auto in the menu is saved, the card's is per panel.
  const launch = launchPermissions(selectedNativePermission, autoApproveCommands);
  const commandsAutoApproved = launch.autoApproveCommands;
  const model = conversationSession.model;
  const [missionPresent, setMissionPresent] = useState(false);
  // Completion is durable Mission state; delivery is a normal persisted chat
  // message. Reopening the planning chat picks up missed reports once.
  useEffect(() => {
    setMissionPresent(false);
    if (!workspaceRoot) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        // Filter on the Rust side: read only this conversation's missions
        // instead of every mission's full bundle every 1.5 s.
        const owned = await listDurableMissionsForCoordinator(workspaceRoot, currentId);
        if (!live || conversationSessionRef.current.conversationId !== currentId) return;
        setMissionPresent(owned.length > 0);
        if (conversationSessionRef.current.run.active) return;
        const next = appendMissionReports(msgsRef.current, owned, currentId);
        if (next !== msgsRef.current) setMsgs(next);
      } catch (error) { console.warn("Mission report delivery failed", error); }
      finally { if (live) timer = setTimeout(() => void read(), 1500); }
    };
    void read();
    return () => { live = false; clearTimeout(timer); };
  }, [workspaceRoot, currentId]);
  // A thread carried in from a CLI session a terminal is still driving
  // (`continueRunInFocus`) follows that session: one stat per tick, the
  // transcript re-folded when it grew, the terminal's turn worn as this
  // conversation's working row, and the composer held while it runs — a
  // headless `--resume` on top of a live turn would drive one session from
  // two sides. It stops for good once Klide takes its first turn here: from
  // then on the Harness transcript is the record and the file is not read.
  const followedSession =
    variant === "focus" && isDelegateId(provider) ? conversationSession.delegateSession ?? null : null;
  const [terminalTurn, setTerminalTurn] = useState<"running" | "waiting" | null>(null);
  useEffect(() => {
    setTerminalTurn(null);
    if (!followedSession || !isDelegateId(provider) || klideRanForRef.current === currentId) return;
    // A thread Klide has already answered in carries timed messages the fold
    // never writes; a reopened one is recognised the same way.
    if (msgsRef.current.some((m) => m.role === "assistant" && m.ts !== undefined)) return;
    let live = true;
    let stopped = false;
    let seen: string | null = null;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      let delay = 2500;
      try {
        if (conversationSessionRef.current.run.active) { stopped = true; setTerminalTurn(null); return; }
        const tail = await tailCliSession(provider, followedSession, seen);
        if (!live || conversationSessionRef.current.conversationId !== currentId) return;
        if (!tail) { stopped = true; setTerminalTurn(null); return; }
        seen = tail.stamp;
        setTerminalTurn(tail.status === "done" ? null : tail.status);
        if (tail.messages && !conversationSessionRef.current.run.active) {
          const next = runMessagesToMsgs(tail.messages, provider);
          const prev = msgsRef.current;
          const same = next.length === prev.length && next.every((m, i) => m.content === prev[i].content && m.role === prev[i].role);
          if (!same) setMsgs(next);
        }
        if (tail.status === "running") delay = 1000;
      } catch (error) { console.warn("Following the CLI session failed", error); }
      finally { if (live && !stopped) timer = setTimeout(() => void tick(), delay); }
    };
    void tick();
    return () => { live = false; clearTimeout(timer); };
  }, [followedSession, provider, currentId]);
  const currentForkedFrom = conversationSession.forkedFrom;
  // The mark for a response whose own turn carries no stamp — everything
  // stored before the fold started recording one. The thread's origin is the
  // best available answer there, and it is a better one than the picker's
  // current pair: relabelling every old turn each time the model changes is
  // precisely what this stopped doing.
  // Who asked, drawn once so it can sit against every user turn: a thread with
  // a mark on one side only reads as a log of answers, and this is a
  // discussion — two participants, each turn attributed to the one who made it.
  const { username, avatarUrl } = useUserInfo();
  // …unless you'd rather not look at yourself. Off, the mark and its gutter
  // both go: the bubbles keep the right edge to themselves.
  const [showAskerAvatar] = useSetting(SETTINGS.showAskerAvatar);
  const [pasteLongTextAsFile] = useSetting(SETTINGS.pasteLongTextAsFile);
  /** The mark for one response: what produced THAT turn. A thread continued on
   *  another model shows both, each against the turn it actually ran.
   *
   *  Each half falls back on its own. The rule used to be all-or-nothing —
   *  a turn missing *both* halves borrowed the thread's, a turn missing one
   *  got a null in its place — so a turn stamped with a runner and no model
   *  drew the runner alone while the turn under it drew the pair. Same
   *  conversation, same agent, two different marks; nothing about the run had
   *  changed, only what that turn happened to record. Replayed CLI transcripts
   *  are the common case: they know which delegate produced them and never a
   *  per-turn model.
   *
   *  The thread's origin is the right filler, and a better one than the
   *  picker's current pair: relabelling every old turn each time the model
   *  changes is precisely what stamping stopped doing. */
  function responseMark(stamp: { provider?: ProviderId; model?: string }) {
    return conversationMark(
      stamp.model ?? conversationSession.originModel ?? model,
      stamp.provider ?? conversationSession.originProvider ?? provider,
      22,
    );
  }
  const conversationGitMeta = useMemo(
    () => ({
      branch: conversationSession.branch,
      worktree: conversationSession.worktree,
    }),
    [conversationSession.branch, conversationSession.worktree],
  );
  const displayedBranch = displayedConversationBranch(conversationGitMeta.branch);
  /** Index of the last message that is part of the exchange — queued turns are
   *  parked below it and don't move the tail. */
  const lastExchangeIndex = useMemo(() => {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role === "user" && m.queueState === "queued") continue;
      // A background subagent's report rides beside the exchange, not at its
      // end — otherwise the main turn's live tool result stops reading as live
      // the moment an @role bubble is dropped below it.
      if (m.role === "assistant" && m.subagentRunId) continue;
      return i;
    }
    return -1;
  }, [msgs]);
  const streaming = conversationSession.run.active;
  const turnSubagentRows = useMemo(() => turnSubagents(msgs, streaming, workspaceRoot), [msgs, streaming, workspaceRoot]);
  // A Delegate CLI that finished its answer but keeps its Run open on
  // background work it started (Claude Code watching a PR's checks): a queued
  // message waits for that work, so say what it waits on and offer to end it.
  const backgroundWait = useMemo(() => {
    if (!streaming) return null;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role === "user" && m.queueState === "queued") continue;
      if (m.role !== "assistant" || !m.answerEnded) return null;
      const watch = turnGithubWatches(msgs, workspaceRoot, streaming).find((w) => w.running);
      if (watch) return { on: watch.target.kind === "pr" ? `the PR #${watch.target.id} watch` : `the run #${watch.target.id} watch` };
      const shell = turnSubagentRows.find((row) => row.status === "running" && row.kind === "shell");
      return { on: shell?.task ? `“${shell.task}”` : "the background work" };
    }
    return null;
  }, [msgs, streaming, turnSubagentRows, workspaceRoot]);
  const missionReceipt = useMemo(() => {
    for (const msg of [...msgs].reverse()) {
      if (msg.role !== "tool" || msg.toolName !== "plan_mission") continue;
      const receipt = parsePlanMissionReceipt(msg.content);
      if (receipt) return receipt;
    }
    return null;
  }, [msgs]);
  const hasSideMessages = msgs.length > 0;
  useEffect(() => {
    sideQuestion?.onActivityChange?.({ parentId: sideQuestion.parentId, active: streaming, hasContent: hasSideMessages });
  }, [sideQuestion?.parentId, sideQuestion?.onActivityChange, streaming, hasSideMessages]);
  const activity = conversationSession.run.activity;
  void activity;
  function changeModel(nextModel: string) {
    transitionConversation({ type: "configured", model: nextModel });
    onModelChange(nextModel);
  }
  /** The model the Provider substituted for a pick it no longer serves. Read
   *  and cleared by the persist effect, so a substitution is never written
   *  back as this Provider's remembered model. */
  const autoPickedModelRef = useRef<string | null>(null);
  /** Move off a model the Provider retired. Same transition as a human pick —
   *  the session and the host both have to follow — but not remembered as one. */
  function retireModel(nextModel: string) {
    autoPickedModelRef.current = nextModel;
    changeModel(nextModel);
  }
  // A restored Conversation owns its Provider/model pair. Notify the host on
  // first mount instead of letting the host's stale panel preferences overwrite
  // that pair; subsequent host model *changes* are ordinary configuration edits.
  // Only changes: `onModelChange` is a fresh closure on every App render, so
  // this effect re-runs constantly, and "differs from the session" would make
  // each of those re-runs an edit — a host stuck on a stale layout model then
  // rewrites the model of a Conversation that already ran on another one
  // (`modelSelection.ts` records the thread this cost).
  const modelSyncStartedRef = useRef(false);
  const lastHostModelRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const adopted = hostModelAdoption({
      hostModel,
      lastHostModel: lastHostModelRef.current,
      sessionModel: conversationSessionRef.current.model,
    });
    const firstSync = !modelSyncStartedRef.current;
    modelSyncStartedRef.current = true;
    lastHostModelRef.current = hostModel;
    if (firstSync) {
      if (conversationSessionRef.current.model !== hostModel) {
        onModelChange(conversationSessionRef.current.model);
      }
      return;
    }
    if (!adopted) return;
    const pair = hostPairAdoption({
      adoptedModel: adopted,
      hostProvider,
      sessionProvider: conversationSessionRef.current.provider,
      hasMessages: conversationSessionRef.current.messages.length > 0,
    });
    if (!pair) return;
    transitionConversation({ type: "configured", ...pair });
    if (pair.provider && panelId) localStorage.setItem(`klide.provider.${panelId}`, pair.provider);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostModel, onModelChange]);
  // The Provider follows the same rule as the model above, and for a sharper
  // reason: the Focus hero edits this panel's provider+model pair from outside
  // while the panel is mounted behind it. The model was the only live prop, so
  // a hero pick landed the new Provider's model on the OLD Provider — that is
  // how `qwen3.6:latest` went out to OpenRouter and came back a 400. Applying
  // both in one transition keeps the pair honest; mount is exempt, since a
  // restored Conversation owns its pair and pushes it UP instead.
  const providerSyncStartedRef = useRef(false);
  useEffect(() => {
    if (!providerSyncStartedRef.current) {
      providerSyncStartedRef.current = true;
      return;
    }
    if (!hostProvider || hostProvider === conversationSessionRef.current.provider) return;
    // hostModel is this render's value, so a host that moved both (the hero)
    // is already offering the matching model; a host that moved only the
    // Provider falls back to that Provider's own remembered model.
    const pairedModel =
      hostModel && hostModel !== conversationSessionRef.current.model
        ? hostModel
        : switchModelForProvider(hostProvider);
    transitionConversation({ type: "configured", provider: hostProvider, model: pairedModel });
    if (pairedModel !== hostModel) onModelChange(pairedModel);
    if (panelId) localStorage.setItem(`klide.provider.${panelId}`, hostProvider);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostProvider]);
  useEffect(() => {
    const restoredProvider = conversationSessionRef.current.provider;
    if (restoredProvider === requestedProviderRef.current) return;
    if (panelId) localStorage.setItem(`klide.provider.${panelId}`, restoredProvider);
    onProviderChange?.(restoredProvider);
    // Restore notification is intentionally mount-only; live Provider changes
    // go through selectProvider below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const draftKey = composerDraftKey(workspaceRoot, currentId);
  const { text: input, setText: setInput, attachments: pendingAttachments, setAttachments: setPendingAttachments } = useComposerDraft(draftKey);
  const [composerFocused, setComposerFocused] = useState(false);
  // Mode / reflection / context popovers live in `usePortalMenu` (declared
  // with the mode + reflection menus below) — same names, so render is unchanged.
  const [summarizing, setSummarizing] = useState(false);
  const [generatingSkill, setGeneratingSkill] = useState(false);
  // Subtle inline "Auto-saved to memory" line under the composer. Surfaces for
  // ~4s after a run completes, then fades. Cleared on the next send or abort.
  const [autoMemoryNotice, setAutoMemoryNotice] = useState<string | null>(null);
  // Index of the assistant message whose Copy button just fired, for a brief
  // "Copied" confirmation. Reset on the next copy or render of a new message.
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const terminalSendPending = useRef(false);
  // Inline editing of a user message: index being edited + draft text.
  // Editing happens in place — the bubble swaps to a textarea, the
  // trailing conversation stays untouched. Commit on ⌘/Ctrl+Enter or
  // blur; Escape cancels and restores the original.
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [editingDraft, setEditingDraft] = useState("");
  const autoMemoryTimerRef = useRef<number | null>(null);

  const lastPublishRef = useRef({ count: -1, streaming: false, meta: "" });
  useEffect(() => {
    if (msgs.length === 0) {
      // Active chat is empty — explicitly settle the MC row for this
      // panel so a user-initiated "new chat" doesn't leave a stale
      // "running" entry behind. View switches don't hit this branch
      // (msgs stays non-empty in the persisted store), so they no
      // longer kill the live row.
      settleKlideConvo(currentId);
      lastPublishRef.current = { count: -1, streaming: false, meta: "" };
      return;
    }
    const last = lastPublishRef.current;
    const metaKey = JSON.stringify({
      id: currentId,
      provider,
      model: model ?? null,
      cwd: workspaceRoot,
      branch: conversationGitMeta.branch,
      worktree: conversationGitMeta.worktree,
      delegateSession: conversationSession.delegateSession ?? null,
      forkedFrom: currentForkedFrom ?? null,
    });
    if (streaming && last.streaming && last.count === msgs.length && last.meta === metaKey) return;
    lastPublishRef.current = { count: msgs.length, streaming, meta: metaKey };
    // The Mission Control row derives from the same Stored conversation
    // snapshot the history index persists (`conversationToConvo`) — one shape,
    // one title rule, not a third inline copy of either.
    const snapshot = snapshotConversationSession(conversationSessionRef.current);
    const convo = snapshot ? conversationToConvo(snapshot) : null;
    if (!convo) return;
    publishKlideConvo({
      ...convo,
      // An idle convo that finished its turn is "done", not "waiting" — a
      // genuine pause (diff approval) keeps `streaming` true, so non-streaming
      // always means the turn completed. Marking it "waiting" wrongly filed
      // every answered chat under Mission Control's "Blocked / Needs you".
      status: streaming ? "running" : "done",
    });
  }, [msgs, streaming, provider, model, workspaceRoot, currentId, currentForkedFrom, conversationGitMeta]);

  // Git status can arrive after the panel mounts. Until the first message is
  // sent, keep the new Conversation's branch snapshot aligned with the branch
  // it would actually run on; once messages exist, the snapshot is immutable.
  useEffect(() => {
    const current = conversationSessionRef.current;
    if (
      current.messages.length === 0 &&
      workspaceBranch &&
      current.branch !== workspaceBranch
    ) {
      transitionConversation({ type: "branch-captured", branch: workspaceBranch });
    }
  }, [workspaceBranch]);

  const [contextLimit, setContextLimit] = useState<number | null>(null);
  const [maxOutputTokens, setMaxOutputTokens] = useState<number | null>(null);
  // The provider's own prompt-token count from the latest finished turn — the
  // authoritative "how full is the context" number (it's exactly what the
  // model counted: system prompt + tools + history). `null` until the first
  // turn reports usage, or for providers that don't (subscription CLIs); we
  // fall back to a char-length estimate then.
  const [measuredPromptTokens, setMeasuredPromptTokens] = useState<number | null>(null);
  const [measuredUsageTokens, setMeasuredUsageTokens] = useState<{ prompt: number; completion: number } | null>(null);
  // The window the last settled turn actually ran in (Ollama's sized
  // `num_ctx`, reported on the final frame). `null` until a turn reports one;
  // the gauge then divides by the expected working window instead.
  const [reportedContextWindow, setReportedContextWindow] = useState<number | null>(null);
  const [toolSchemaTokens, setToolSchemaTokens] = useState(0);
  // Per-model list price (USD / million in+out tokens), or null for local /
  // subscription / unknown models. Fetched per model; drives per-message and
  // per-conversation cost from each turn's token usage.
  const [pricing, setPricing] = useState<{ inputPerMillion: number; outputPerMillion: number } | null>(null);
  // Manual compaction (/compact, the Compact button): Rust folds the older
  // turns into a summary marker (agent_compact_conversation) and keeps the
  // newest verbatim. A Run that outgrows its window does the same by itself;
  // that marker arrives as a live `context_compacted` event.
  const [compacting, setCompacting] = useState(false);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [contextMode] = useState<ProjectContextMode>(
    () => (localStorage.getItem("klide.contextMode") as ProjectContextMode) || "auto"
  );
  const [connected, setConnected] = useState(false);
  const [serverRunning, setServerRunning] = useState(false);
  const [serverStarting, setServerStarting] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  // Distinct files this run has written, so the composer can offer a one-click
  // "undo what this run did" without a round-trip to Mission Control. Reset
  // when the conversation changes (a loaded-from-history run reverts via the
  // CheckpointPanel instead). Set is the source of truth; count drives render.
  const runChangedPathsRef = useRef<Set<string>>(new Set());
  const [revertableFiles, setRevertableFiles] = useState(0);
  // Bumped when Undo or Accept consumes the checkpoints, so a result card
  // rereads them — the card offers Undo only while some are left on disk.
  const [checkpointsVersion, setCheckpointsVersion] = useState(0);
  const [reverting, setReverting] = useState(false);
  const [acceptingChanges, setAcceptingChanges] = useState(false);
  // Set when the user hits Stop while a local server is still warming up —
  // there is no harness run to abort yet, so we flag the pending send to bail
  // once the server is ready instead of launching a turn they backed out of.
  const cancelledWarmupRef = useRef(false);
  const [serverRefresh, setServerRefresh] = useState(0);
  useEffect(() => {
    const refresh = () => setServerRefresh((n) => n + 1);
    window.addEventListener(LOCAL_MODEL_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(LOCAL_MODEL_CHANGED_EVENT, refresh);
  }, []);
  const [agentMode, setAgentMode] = useState<AgentMode>(
    loadAgentMode
  );
  const agentModeRef = useRef(agentMode);
  const [modelSupportsTools, setModelSupportsTools] = useState(true);
  const [modelSupportsReflection, setModelSupportsReflection] = useState(false);
  // The exact levels this pair accepts. The picker offers these and nothing
  // else: a Codex model publishes its own set (no `minimal`, sometimes a `max`
  // and an `ultra`), and a level outside it is one the CLI rejects.
  const [modelReflectionLevels, setModelReflectionLevels] = useState<string[]>([]);
  const [modelDefaultReasoningLevel, setModelDefaultReasoningLevel] = useState<string>();
  const [modelSupportsVision, setModelSupportsVision] = useState(false);
  // A saved transcript is view-only until the user sends again. In particular,
  // don't let Ollama's reflection probe or historical token-count pass load a
  // cold model merely because the user browsed history.
  const [modelActivationDeferred, setModelActivationDeferred] = useState(
    () => Boolean(resumeConversation) || conversationSession.messages.length > 0,
  );
  const manuallyInspectedModelRef = useRef<string | null>(null);
  // Whether a file is being dragged over the panel (drives the drop overlay).
  const [fileDragOver, setFileDragOver] = useState(false);
  // A conversation image opened full-size (data URI), or null when closed.
  const [lightboxImage, setLightboxImage] = useState<string | null>(null);
  const lightboxRef = useRef<HTMLDivElement>(null);
  useModalFocus(lightboxRef, !!lightboxImage);
  const remoteMachine = isRemoteProvider(provider) ? conversationMachine(currentId) : null;
  const { open: designOpen, onScreen: previewOnScreen, opened: previewed, show: showPreview, hide: hidePreview, sessionKey } = useConversationPreview(workspaceRoot, currentId, !!remoteMachine);
  const [previewWidth, setPreviewWidth] = useState<number>();
  const conversationRef = useRef<HTMLElement>(null);
  const openDesignRef = useRef<(preview?: boolean, request?: PreviewRequest) => void>(() => {});
  openDesignRef.current = (asPreview = false, request) => {
    // Asked for by hand, the preview is a toggle; an agent only ever shows it.
    if (asPreview && !request && designOpen) { hidePreview(); return; }
    if (remoteMachine) { notify("The app preview works for projects on this Mac."); return; }
    if (!workspaceRoot) { notify("Open a project first. The preview shows its running app."); return; }
    if (!asPreview && !uiConversationRef.current) { notify("Design mode is for conversations about the interface — say which screen or component you want to work on."); return; }
    const r = conversationRef.current?.getBoundingClientRect();
    const right = variant !== "focus" && r && r.left > window.innerWidth / 2 ? Math.round(window.innerWidth - r.left + 8) : 8;
    showPreview(asPreview, right, request);
  };
  // Design mode is offered only on conversations about the interface.
  const uiConversation = useMemo(() => isInterfaceConversation(msgs), [msgs]);
  const uiConversationRef = useRef(uiConversation);
  uiConversationRef.current = uiConversation;
  const [openDesign] = useState(() => (asPreview = false, request?: PreviewRequest) => openDesignRef.current(asPreview, request));
  useEffect(() => registerDesignOpener(openDesign), [openDesign]);
  // The OS file picker behind the + menu's attach row — for a photo or
  // document that isn't in the workspace, so it can't be reached with `@`.
  const filePickerRef = useRef<HTMLInputElement>(null);
  const {
    open: modeOpen,
    pos: modeMenuPos,
    triggerRef: modeTriggerRef,
    menuRef: modeMenuRef,
    openMenu: openModeMenu,
    close: closeModeMenu,
  } = usePortalMenu({
    computePos: (rect) => {
      const width = 238;
      return {
        bottom: Math.round(window.innerHeight - rect.top + 8),
        left: Math.round(Math.min(Math.max(8, rect.left), window.innerWidth - width - 8)),
      };
    },
    closeOnOutsideClick: true,
  });
  const {
    open: reflectionOpen,
    pos: reflectionMenuPos,
    triggerRef: reflectionTriggerRef,
    menuRef: reflectionMenuRef,
    openMenu: openReflectionMenu,
    close: closeReflectionMenu,
  } = usePortalMenu({
    computePos: (rect) => {
      const width = 176;
      return {
        bottom: Math.round(window.innerHeight - rect.top + 8),
        left: Math.round(Math.min(Math.max(8, rect.left), window.innerWidth - width - 8)),
      };
    },
    closeOnOutsideClick: true,
  });
  // The header's "More actions" menu. Portalled: a narrow floating panel
  // clips anything that hangs past its edge, and the menu is wider than the
  // space left of its button.
  const {
    open: actionsOpen,
    pos: actionsMenuPos,
    triggerRef: actionsTriggerRef,
    menuRef: actionsMenuRef,
    openMenu: openActionsMenu,
    close: closeActionsMenu,
  } = usePortalMenu({
    computePos: (rect) => {
      const width = ACTIONS_MENU_WIDTH;
      return {
        top: Math.round(rect.bottom + 6),
        left: Math.round(Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8)),
      };
    },
    closeOnOutsideClick: true,
  });
  // The breakdown kind under the pointer — its segment and row stay lit, the
  // rest of the popover's kinds step back.
  const [contextFocusRow, setContextFocusRow] = useState<string | null>(null);
  // The row whose parts the flyout beside the popover lists, and where that
  // row sits in the popover so the flyout lines up with it.
  const contextPanelId = useId();
  const [contextDetail, setContextDetail] = useState<{ id: string; top: number } | null>(null);
  const {
    open: contextHover,
    pos: contextTooltipPos,
    triggerRef: contextTriggerRef,
    menuRef: contextMenuRef,
    openMenu: openContextTooltip,
    close: closeContextTooltip,
  } = usePortalMenu({
    computePos: (rect) => {
      const viewportPad = 8;
      const width = Math.min(360, Math.max(272, window.innerWidth - viewportPad * 2));
      const idealLeft = rect.right - width;
      return {
        bottom: Math.round(window.innerHeight - rect.top + 8),
        left: Math.round(Math.min(Math.max(viewportPad, idealLeft), window.innerWidth - width - viewportPad)),
        width: Math.round(width),
        compact: width < 330,
      };
    },
  });
  // The gauge's panel closes a beat after the pointer leaves the ring, so it
  // can travel into the panel and use it; entering the panel holds it open.
  const contextReleaseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdContextPanel = useCallback(() => {
    if (contextReleaseTimer.current) clearTimeout(contextReleaseTimer.current);
    contextReleaseTimer.current = null;
  }, []);
  const releaseContextPanel = useCallback(() => {
    holdContextPanel();
    if (contextMenuRef.current?.contains(document.activeElement) || document.activeElement === contextTriggerRef.current) return;
    contextReleaseTimer.current = setTimeout(closeContextTooltip, 180);
  }, [holdContextPanel, closeContextTooltip, contextMenuRef, contextTriggerRef]);
  useEffect(() => holdContextPanel, [holdContextPanel]);
  const toggleMode = () => {
    if (sideQuestionParent) return;
    setNextSendMode(null);
    setAgentMode((m) => {
      // Two rows to walk: Plan and Work. A model with no tools has only Plan.
      const order: AgentMode[] = modelSupportsTools || providerDelegatesWork ? ["plan", "goal"] : ["plan"];
      const next = order[(order.indexOf(m) + 1) % order.length] ?? "goal";
      agentModeRef.current = next;
      saveAgentMode(next);
      return next;
    });
  };
  function selectMode(mode: AgentMode, closeMenu = true) {
    if (sideQuestionParent) return;
    setNextSendMode(null);
    agentModeRef.current = mode;
    setAgentMode(mode);
    saveAgentMode(mode);
    if (closeMenu) closeModeMenu();
  }
  useEffect(() => { agentModeRef.current = agentMode; }, [agentMode]);
  // Outside-click + scroll/resize auto-close for all three popovers now lives
  // in usePortalMenu, not five hand-rolled effects here.

  const [fileList, setFileList] = useState<string[]>([]);
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  // When `@` opens the menu at the very start of the message, offer subagents
  // (above files). Mid-message `@` stays file-only, so the two never clash.
  const subagentMatches = mention?.atStart ? matchSubagents(mention.query) : [];
  const mentionMatches = mention !== null ? fuzzyFiles(fileList, mention.query) : [];
  const mentionTotal = subagentMatches.length + mentionMatches.length;

  // Two different facts, long conflated behind one flag.
  //
  // `providerDelegatesWork` — a *capability*: this provider edits the
  // workspace itself, so Goal mode needs no tool probe,
  // and the context lens has nothing to add.
  //
  // `delegateSession` — a *surface*: the conversation IS the CLI's interactive
  // session, so the canvas hosts its terminal and the composer types into the
  // PTY. That is right for a workbench panel and wrong for Focus, which is the
  // chat-first surface: there the same delegate runs one-shot and headless
  // (`delegate/chat.rs`, `claude -p --output-format text`) and its answer is
  // rendered as an ordinary Klide message.
  const providerDelegatesWork = isDelegateProvider(provider);
  // Where this conversation runs (`conversationMachines.ts`). A conversation
  // on a Remote machine uses the native Run host stream in every surface.
  const [, setMachineTick] = useState(0);
  useEffect(() => subscribeConversationMachines(() => setMachineTick((t) => t + 1)), []);
  // Rust owns where it runs; opening a conversation re-reads it.
  useEffect(() => { if (currentId) void refreshConversationMachines(); }, [currentId]);
  const nativeRemoteMachine = remoteMachine && conversationMachineIsNative(currentId) ? remoteMachine : null;
  const delegateSession = providerDelegatesWork && (remoteMachine ? !nativeRemoteMachine : variant !== "focus");
  const isLocalProvider = isManagedLocalProvider(provider);
  // Moving a conversation that ran here to a Remote machine (`MoveToMachine`).
  // A turn still running moves as soon as it ends.
  const [pendingMove, setPendingMove] = useState<{ id: string; machineId: string; choice?: MachineChoice } | null>(null);
  const [moving, setMoving] = useState(false);
  const canMove = !remoteMachine && !!workspaceRoot && isRemoteProvider(provider) && !delegateSession && !sideQuestionParent && msgs.length > 0;
  // …and bringing one that runs on a machine back here.
  const canBringBack = !!nativeRemoteMachine && !!workspaceRoot && !sideQuestionParent;
  async function moveConversation(id: string, machineId: string, choice?: MachineChoice) {
    if (!workspaceRoot) return;
    setMoving(true);
    try {
      // The move's wire and toasts load with the menu, off first paint.
      const { runConversationMove, runConversationBringBack } = await import("./ai/MoveToMachine");
      if (machineId === THIS_MAC) {
        // A first message Rust never placed has nothing to bring back.
        await refreshConversationMachines();
        if (requestedConversationMachine(id)) cancelConversationMachineRequest(id);
        else {
          const away = conversationMachine(id);
          if (away) await runConversationBringBack(id, away, workspaceRoot);
        }
      } else if (choice && choice.root === workspaceRoot && choice.provider === provider && choice.model === model) {
        await runConversationMove(id, choice, workspaceRoot);
      } else {
        notify("The conversation changed. Choose the destination again.", { tone: "warn" });
      }
    } finally {
      // Rust owns placement: the cache follows it whatever the reply said, so
      // a lost reply can't leave Move offered for a conversation already moved.
      await refreshConversationMachines();
      setMoving(false);
      setPendingMove((current) => (current?.id === id ? null : current));
    }
  }
  const movingRef = useRef(false);
  useEffect(() => {
    if (!pendingMove || pendingMove.id !== currentId || streaming || movingRef.current) return;
    movingRef.current = true;
    void moveConversation(pendingMove.id, pendingMove.machineId, pendingMove.choice).finally(() => { movingRef.current = false; });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingMove, currentId, streaming]);
  // A panel handed an explicit conversation — a Mission Control reattach, a
  // race-watch column — holds that thread from its first frame, but nothing
  // wrote it down: the durable binding is written by identity transitions, and
  // reattaching to a Run that has already settled makes none. The rail derives
  // what is open from those bindings, so a watched racer could sit on the
  // canvas while the history tree said nothing was there. Record it on mount.
  useEffect(() => {
    if (panelId && initialConversationId) {
      persistConversationSessionBinding(panelId, conversationSessionRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // A delegate conversation's identity IS its PTY session id
  // (`{convoId}:{provider}`), so persist the panel↔convo pairing the moment
  // the provider/convo binds — not on turn start like hosted chats, because a
  // delegate session is driven through the PTY, never through the harness
  // turn path that writes this record. Without it, an app relaunch rotates
  // the panel to a fresh convo id and spawns a brand-new CLI instead of
  // reattaching to the same session — which, with the ptyd daemon on, is
  // still alive and waiting.
  useEffect(() => {
    if (panelId && delegateSession) {
      persistConversationSessionBinding(panelId, conversationSessionRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelId, delegateSession, currentId]);
  // A stretch of uninterrupted tool work folds into one row (see toolRuns.ts).
  // The message loop below is untouched: this rewrites its *output*, dropping a
  // closed run's nodes and putting a summary in their place. Doing it there
  // rather than inside the loop keeps one renderer for a tool row — the rows
  // you get back on open are the very same elements, not a second drawing of
  // them.
  const delegationThoughts = useMemo(() => delegationThinking(msgs), [msgs]);
  const toolPairing = useMemo(() => pairToolResults(msgs), [msgs]);
  const responseStatsByRow = useMemo(() => responseStats(msgs), [msgs]);
  // The row still arriving, while the run is live: the fold keeps it at the
  // foot of the work it follows rather than reading it as the answer.
  const arrivingRow = streaming && msgs[msgs.length - 1]?.role === "assistant" ? msgs.length - 1 : undefined;
  const toolRuns = useMemo(() => groupToolRuns(msgs, toolPairing, { streaming: arrivingRow }), [msgs, toolPairing, arrivingRow]);
  const runFailures = useMemo(() => runFailurePresentation(msgs, toolRuns), [msgs, toolRuns]);
  // Which messages have handed their mark to a folded row's header. A turn
  // that opens with tool work keeps its mark on the header in *both* states —
  // a mark that appears and disappears as you click reads as the row moving,
  // and the eye follows the mark, not the text. The message underneath must
  // therefore not draw a second one when the run opens.
  const toolRunMarkOwners = useMemo(() => {
    const owners = new Set<number>();
    for (const run of toolRuns) {
      const first = msgs[run.start];
      const before = msgs[run.start - 1];
      if (
        first?.role === "assistant" &&
        (!before || (before.role !== "assistant" && before.role !== "tool"))
      ) {
        owners.add(run.start);
      }
    }
    return owners;
  }, [toolRuns, msgs]);
  // Which turns sit inside a fold, and which answers handed their reasoning
  // to the fold that led to them (`ToolRun.answer`).
  const foldedTurns = useMemo(() => {
    const inRun = new Set<number>();
    const answers = new Set<number>();
    for (const run of toolRuns) {
      for (let i = run.start; i < run.end; i++) inRun.add(i);
      if (run.answer !== undefined) answers.add(run.answer);
    }
    // A reply to an answered question keeps its thought out of view too: one
    // fold at the top of the turn, none between the question and the verdict.
    for (const i of turnsAfterQuestions(msgs, toolPairing)) answers.add(i);
    for (const i of missionPlanningRows(msgs, toolPairing).hideThinking) answers.add(i);
    return { inRun, answers, verdicts: questionVerdicts(msgs, toolPairing) };
  }, [toolRuns, msgs, toolPairing]);
  const [openToolRuns, setOpenToolRuns] = useState<Set<number>>(() => new Set());
  function toggleToolRun(start: number) {
    setOpenToolRuns((prev) => {
      const next = new Set(prev);
      if (!next.delete(start)) next.add(start);
      return next;
    });
  }
  function stackToolRuns(nodes: ReactNode[]): ReactNode[] {
    if (toolRuns.length === 0) return nodes;
    const out: ReactNode[] = [];
    const movedFailures = new Set<number>();
    let cursor = 0;
    for (const run of toolRuns) {
      for (; cursor < run.start; cursor++) if (!movedFailures.has(cursor)) out.push(nodes[cursor]);
      // The runs are computed from *messages*, but this function rewrites the
      // loop's *output* — and the loop sometimes draws nothing for a message
      // (a result its call already drew underneath itself renders null). A
      // run whose rows were all withheld folds nothing: emitting its header
      // would put a "3 tool calls" row over an empty body.
      if (nodes.slice(run.start, run.end).every((n) => n == null)) {
        cursor = run.end;
        continue;
      }
      // Work still happening: the line is the heartbeat — "Working" with a
      // clock ticking from the turn's send time (`ToolRunRow`) — and under
      // it the run is read as a thread, not opened (`LiveWork`): every
      // sentence the model wrote stays, each stretch of calls between them
      // is one quiet line, the call in flight is one line saying what it
      // does. A step that folded away the moment it finished read as the
      // model writing and then losing what it wrote. The Working row at the
      // foot of the conversation stays away while a run has this line. When
      // the answer arrives "Worked for" takes the line and a click gives the
      // real rows back; a click while it works opens them early, and the
      // digest stands down so nothing is drawn twice.
      const working = (streaming || terminalTurn === "running") && run.end === msgs.length;
      const open = openToolRuns.has(run.start);
      const digest = working && !open;
      // Where the live step starts: the run's last message, or — when that
      // is a result drawn under its call — the call's own turn.
      let liveStart = run.end;
      if (working) {
        const last = run.end - 1;
        liveStart = toolPairing.claimed.get(last) ?? last;
      }
      let turnStartedAt: number | undefined;
      if (working) {
        for (let i = run.start - 1; i >= 0; i--) {
          const m = msgs[i];
          if (m.role === "user" || (m.role === "system" && (m.workerReport || m.observer || m.remoteQuestions))) { turnStartedAt = m.ts; break; }
        }
      }
      const { label } = toolRunLabel(run);
      // When a turn opens with tool work, the message wearing the agent's mark
      // is the one this row folds away — and a response with no mark reads as
      // nobody's. The row wears it instead, open or closed, and the message
      // underneath stands down (`toolRunMarkOwners`).
      const first = msgs[run.start];
      const startsResponse = toolRunMarkOwners.has(run.start);
      const mark = startsResponse && first.role === "assistant" ? responseMark(first) : null;
      // The reasoning between the calls folds with them: it stays in its
      // place inside the body, so opening the row shows think → call → think
      // in the order it happened. The answer's own thought is the last row
      // of that body — the fold is everything before the reply, and the
      // reply starts under the rule.
      const answer = run.answer !== undefined ? msgs[run.answer] : undefined;
      out.push(
        <div
          key={`tool-run-${run.start}`}
          data-observer-row={run.start}
          style={{ display: "flex", gap: 10, margin: startsResponse ? "14px 0 8px" : "6px 0 8px" }}
        >
          <div
            aria-hidden="true"
            data-observer-logo={startsResponse ? run.start : undefined}
            style={{
              flexShrink: 0,
              width: 22,
              height: 22,
              marginTop: 1,
              display: "grid",
              placeItems: "center",
            }}
          >
            {startsResponse ? mark?.node ?? <KlideMark size={20} /> : null}
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <ToolRunRow
              label={label}
              expanded={open}
              onToggle={() => toggleToolRun(run.start)}
              working={working ? { since: turnStartedAt } : undefined}
            />
          </div>
        </div>,
      );
      for (const [index, failure] of runFailures) {
        if (failure.activityStart === run.start && nodes[index] != null) {
          out.push(nodes[index]);
          movedFailures.add(index);
        }
      }
      // The rows stay mounted either way and the wrapper animates its height
      // (see `.klide-tool-run-body`). Mounting them only when open would make
      // the close instant — there is nothing left to animate once the content
      // is gone — and it saves nothing: the loop above already built them.
      out.push(
        <div
          key={`tool-run-body-${run.start}`}
          className="klide-tool-run-body"
          data-open={open ? "true" : "false"}
          // Not `aria-hidden`: the rows it hides hold focusable disclosure
          // controls, and hiding a focusable element from assistive tech
          // without taking it out of the tab order strands the keyboard on a
          // control nobody can see. `inert` does both.
          inert={!open}
        >
          <div>
            {nodes.slice(run.start, liveStart)}
            {answer?.role === "assistant" && (
              <div data-conversation-thinking={run.answer} style={{ display: "flex", gap: 10, margin: "3px 0" }}>
                <div aria-hidden="true" style={{ flexShrink: 0, width: 22 }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <ThinkingBlock text={extractThinking(answer)} streaming={false} thinkingMs={answer.thinkingMs} />
                </div>
              </div>
            )}
          </div>
        </div>,
      );
      // What is in view while the run works: the digest, or — when the
      // operator opened the rows early — the step in flight drawn in full
      // under the open body, which it joins once it is done.
      if (digest) {
        out.push(
          <div key={`tool-run-live-${run.start}`} className="klide-tool-run-live">
            <LiveWork msgs={msgs} start={run.start} end={run.end} pairing={toolPairing} />
          </div>,
        );
      } else if (liveStart < run.end) {
        out.push(
          <div key={`tool-run-live-${run.start}`} className="klide-tool-run-live">
            {nodes.slice(liveStart, run.end)}
          </div>,
        );
      }
      cursor = run.end;
    }
    for (; cursor < nodes.length; cursor++) if (!movedFailures.has(cursor)) out.push(nodes[cursor]);
    return out;
  }

  // Portalled to <body> like the composer popovers: the menu is taller than
  // the panel's clip region (`.floating-panel` is overflow: hidden), so an
  // in-tree absolute menu gets cut off and its own scrollbar never engages.
  // Standard panels open down from the header; Focus mode moves this same
  // control into the bottom composer and opens it upward instead.
  const {
    open: providerOpen,
    pos: providerMenuPos,
    triggerRef: providerTriggerRef,
    menuRef: providerMenuRef,
    openMenu: openProviderMenu,
    close: closeProviderMenu,
  } = usePortalMenu<{ top?: number; bottom?: number; left: number; maxHeight: number }>({
    computePos: (rect) => {
      const pad = 8;
      const width = 236; // menu width — used for the viewport clamp
      if (variant === "focus") {
        return {
          bottom: Math.round(window.innerHeight - rect.top + 6),
          left: Math.round(Math.min(Math.max(pad, rect.left), window.innerWidth - width - pad)),
          maxHeight: Math.round(Math.min(440, rect.top - 6 - pad)),
        };
      }
      return {
        top: Math.round(rect.bottom + 6),
        left: Math.round(Math.min(Math.max(pad, rect.left), window.innerWidth - width - pad)),
        maxHeight: Math.round(Math.min(440, window.innerHeight - rect.bottom - 6 - pad)),
      };
    },
    closeOnOutsideClick: true,
  });
  // The menu plays a short leave animation after closing; closing clears the
  // position, so the last one is held for that window.
  const providerPresence = usePresence(providerOpen, 150);
  const lastProviderMenuPos = useRef(providerMenuPos);
  if (providerMenuPos) lastProviderMenuPos.current = providerMenuPos;
  const shownProviderMenuPos = providerMenuPos ?? (providerPresence.leaving ? lastProviderMenuPos.current : null);
  // The provider menu (agent/providerMenu.ts) — built to be the one set of
  // rows and reasons every picker shows; Focus, Watch CI and a schedule still
  // build their own (TODO.md). Its facts — keys, self-hosted endpoints,
  // custom CLIs, installed and signed-in CLIs — are re-probed each time the
  // menu opens, so one added in Settings shows up without a panel reload. A
  // side question offers no CLI rows: it can't host a CLI session.
  const providerMenuState = useProviderMenu(sideQuestionParent ? "sideQuestion" : "panel", { open: providerOpen });
  // A missing CLI with an official installer opens the install window (same
  // one Settings › Coding agents uses) instead of only dimming.
  const [installFor, setInstallFor] = useState<string | null>(null);
  // Installed but not signed in: the row opens the CLI's own login in a popup
  // terminal instead of selecting a provider that would fail on send.
  const [loginFor, setLoginFor] = useState<string | null>(null);
  // (Outside-click close lives in usePortalMenu; the side card opens on the
  // stack holding the active provider — StackSideMenu.)
  function selectProvider(id: ProviderId) {
    if (sideQuestionParent && isDelegateProvider(id)) return;
    // A Conversation that began in a Delegate stays in it. Picking an API,
    // local or self-hosted Provider here changes where that CLI's tokens come
    // from (a routed model string), not which CLI the thread is; picking
    // another CLI is refused, since the thread's history lives in this one.
    const pick = agentPickForConversation(
      conversationSession.messages.length > 0 ? conversationSession.originProvider : undefined,
      id,
    );
    if (pick.kind === "refuse") {
      closeProviderMenu();
      notify(`This conversation runs in ${providerName(pick.harness)}. Start a new conversation to use ${providerName(id)}.`);
      return;
    }
    if (pick.kind === "route") {
      closeProviderMenu();
      void routeHarnessTo(pick.harness, id);
      return;
    }
    const nextModel = switchModelForProvider(id);
    transitionConversation({ type: "configured", provider: id, model: nextModel });
    onProviderChange?.(id);
    if (panelId) localStorage.setItem(`klide.provider.${panelId}`, id);
    localStorage.setItem("klide.provider", id);
    onModelChange(nextModel);
    closeProviderMenu();
  }
  /** Route the thread's CLI onto another Provider's model, keeping the CLI.
   *  Rust decides whether that pair has an adapter; an unsupported pair is
   *  told, not silently swapped. Takes effect on the CLI's next session. */
  async function routeHarnessTo(harness: ProviderId, source: ProviderId) {
    try {
      const support = await readHarnessSourceSupport(harness, source);
      if (!support.supported) {
        notify(support.reason ?? `${providerName(harness)} has no adapter for ${providerName(source)} yet.`);
        return;
      }
      changeModel(routedModelString(harness, source, switchModelForProvider(source)));
    } catch (e) {
      notify(errMessage(e));
    }
  }
  useEffect(() => { localStorage.setItem("klide.contextMode", contextMode); }, [contextMode]);

  const [slash, setSlash] = useState<SlashQuery | null>(null);
  const cliCommandNames = useCliSlashCommands(provider, workspaceRoot, slash !== null);
  const [slashIdx, setSlashIdx] = useState(0);
  const [nextSendMode, setNextSendMode] = useState<AgentMode | null>(null);

  // The current mode in words, for the /mode peek. Reads state at call time.
  // Mode changes themselves stay silent: the + menu checkmark and the foot
  // bar's standing note are the state, and a transient line above the
  // composer proved to be chrome nobody needed.
  function currentModeText(): string {
    return modePeekText({
      provider, providerLabel: providerName(provider), liveTerminal: !!delegateSession,
      nativePermission: selectedNativePermission, effectiveMode, requireDiffReview, autoApproveCommands,
    });
  }
  // /auto-mode and /review-mode imply Work mode (edits only happen there).
  const goalOrPlan = () => workModeFor({ modelSupportsTools, delegatesWork: providerDelegatesWork });
  // A command that stays in the draft (`/goal`, a Skill) lands where it was
  // typed, with the caret after it — see `replaceSlashWord`.
  const insertSlashPrefix = (prefix: string) => {
    const open = slash;
    const next = open === null
      ? { value: prefix, caret: prefix.length }
      : replaceSlashWord({ value: input, start: open.start, caret: open.start + 1 + open.query.length, prefix });
    setInput(next.value);
    setSlash(null);
    // The textarea holds the body, not the draft: a wired skill is a lede, so
    // the caret lands short of the prefix it stands in for.
    const body = next.caret - (skillTokenOf(next.value, ledes)?.prefix.length ?? 0);
    requestAnimationFrame(() => { const ta = taRef.current; if (ta) { ta.focus(); ta.setSelectionRange(body, body); } });
  };

  // The built-in `/` list is decided by `builtinSlashCommands` from what this
  // surface can do; the closures below are only what each command does here.
  const SLASH_COMMANDS = builtinSlashCommands({
    isSideQuestion: !!sideQuestionParent,
    hasConversation: true,
    delegatesWork: providerDelegatesWork,
    uiConversation,
  }, {
    btw: () => { openSideQuestion(sideQuestionDirective(input) ?? ""); setInput(""); setSlash(null); },
    plan: () => { selectMode("plan"); setInput(""); },
    work: () => { selectMode(goalOrPlan()); setInput(""); },
    goal: () => insertSlashPrefix(GOAL_PREFIX),
    design: () => { setInput(""); setSlash(null); openDesign(); },
    mission: () => insertSlashPrefix(MISSION_PREFIX),
    mode: () => { setInput(""); setSlash(null); notify(currentModeText()); },
    autoMode: () => { setInput(""); setSlash(null); selectMode(goalOrPlan()); onRequireDiffReviewChange?.(false); onAutoApproveCommandsChange?.(false); },
    reviewMode: () => { setInput(""); setSlash(null); selectMode(goalOrPlan()); onRequireDiffReviewChange?.(true); onAutoApproveCommandsChange?.(false); },
    clear: () => {
      // One launching screen per surface: where the host owns it (Focus's
      // start stage), leave to it — the same door as "New task". The next
      // submit starts the fresh conversation; the Run, if any, keeps going
      // in Rust and the unmount lets go of it like any other exit.
      if (onNewChat) { setInput(""); setSlash(null); onNewChat(); return; }
      newConversation();
    },
    compact: () => {
      setInput(""); setSlash(null);
      if (!canCompact) {
        const why = providerDelegatesWork
          ? "This provider manages its own context — nothing to compact here."
          : streaming
            ? "Wait for the current turn to finish, then run /compact."
            : "Nothing to compact yet — the conversation is still short.";
        const note: Msg = { role: "system", content: why };
        msgsRef.current = [...msgsRef.current, note];
        setMsgs(msgsRef.current);
        return;
      }
      void compactConversation();
    },
    handoff: () => saveHandoffToProjectMemory(),
    start: async () => {
      setInput(""); setSlash(null);
      if (!isLocalProvider) {
        const note: Msg = { role: "system", content: `${providerName(provider)} runs in the cloud — there's no local server to start.` };
        msgsRef.current = [...msgsRef.current, note];
        setMsgs(msgsRef.current);
        return;
      }
      // ensureLocalServerReady() flips `serverStarting`, which drives the
      // centered DotGridLoader row ("Starting MLX local server…"). That row is
      // the in-progress animation; on success it just disappears, and on
      // failure the `serverError` banner surfaces the reason — so no extra
      // mode-flash is needed here (that's reserved for /auto-mode etc.).
      await ensureLocalServerReady();
    },
    explain: () => {
      setInput(`${EXPLAIN_PREFIX}@`);
      setNextSendMode("plan");
      setMention(mentionQueryAt(`${EXPLAIN_PREFIX}@`)); setMentionIdx(0);
      void ensureFileList();
      requestAnimationFrame(() => taRef.current?.focus());
    },
    init: () => void send({ origin: "command", ...SLASH_PROMPTS.init }),
    interview: () => {
      // /interview starts a structured code interview in Plan mode (read-only)
      // so the agent can't edit while it reads. The mode rides on the prompt,
      // not on the picker — see SLASH_PROMPTS.
      if (!modelSupportsTools && !providerDelegatesWork) selectMode("plan");
      void send({ origin: "command", ...SLASH_PROMPTS.interview });
    },
  });
  // Skills follow the built-ins; a Claude Code conversation also offers the
  // CLI's own commands, head only (the CLI reads one only when it opens the
  // message). Which rows show where is `composeSlashMenu`'s rule.
  const slashMatches = composeSlashMenu({
    slash,
    builtins: SLASH_COMMANDS,
    skills,
    insert: insertSlashPrefix,
    withCli: (commands) => withCliCommands(commands, cliCommandNames, providerName(provider), (prefix) => {
      setInput(prefix);
      setSlash(null);
      requestAnimationFrame(() => { const ta = taRef.current; if (ta) { ta.focus(); ta.setSelectionRange(prefix.length, prefix.length); } });
    }),
  });

  function acceptSlash(idx: number) { const cmd = slashMatches[idx]; setSlash(null); if (cmd) cmd.run(); }

  async function saveHandoffToProjectMemory() {
    if (!workspaceRoot) {
      setInput("");
      const msg: Msg = { role: "assistant", content: "Open a workspace before saving a project handoff." };
      msgsRef.current = [...msgsRef.current, msg];
      setMsgs(msgsRef.current);
      return;
    }
    const handoff = buildHandoffSummary(msgsRef.current, projectContext);
    setInput("");
    try {
      const entry = await writeMemory(workspaceRoot, {
        title: handoff.title,
        kind: "handoff",
        tags: [],
        sourceRefs: [{ sourceType: "run", id: currentId, label: "Source Run" }],
        supersedes: null,
        goal: handoff.goal,
        plan: [],
        decisions: [],
        filesTouched: handoff.filesTouched,
        nextSteps: handoff.nextSteps,
        notes: handoff.body.replace(/^# /gm, "## "),
        runId: currentId,
        provider,
        model,
        mode: normalizeAgentMode(agentMode),
        status: streaming ? "running" : "done",
      });
      const msg: Msg = {
        role: "assistant",
        content: `Saved to Foundations: ${entry.title}`,
      };
      msgsRef.current = [...msgsRef.current, msg];
      setMsgs(msgsRef.current);
      onMemoryWritten?.({ relPath: entry.relPath, title: entry.title });
    } catch (err) {
      const msg: Msg = {
        role: "assistant",
        content: `Handoff failed: ${err instanceof Error ? err.message : String(err)}`,
      };
      msgsRef.current = [...msgsRef.current, msg];
      setMsgs(msgsRef.current);
    }
  }

  useEffect(() => { setFileList([]); }, [workspaceRoot]);

  const [projectRules, setProjectRules] = useState("");
  const [projectRulesFile, setProjectRulesFile] = useState<string | undefined>(undefined);
  // A note made into a rule edits the rules file: read it again so the next
  // turn carries it without reopening the project.
  const [rulesVersion, setRulesVersion] = useState(0);
  useEffect(() => subscribeMemoryChanged(() => setRulesVersion((v) => v + 1)), []);
  useEffect(() => {
    let cancelled = false;
    async function loadRules() {
      if (!workspaceRoot) { setProjectRules(""); setProjectRulesFile(undefined); return; }
      for (const name of ["AGENTS.md", "CLAUDE.md"]) {
        try {
          if (!(await workspacePathExists(workspaceRoot, name))) continue;
          let text = await readWorkspaceTextFile(workspaceRoot, name);
          if (text.length > 6000) text = text.slice(0, 6000) + "\n…(truncated)";
          if (!cancelled) { setProjectRules(text.trim()); setProjectRulesFile(name); }
          return;
        } catch {}
      }
      if (!cancelled) { setProjectRules(""); setProjectRulesFile(undefined); }
    }
    void loadRules();
    return () => { cancelled = true; };
  }, [workspaceRoot, rulesVersion]);

  async function ensureFileList() {
    if (!workspaceRoot || fileList.length > 0) return;
    try { setFileList(await listWorkspaceFiles(workspaceRoot)); } catch {}
  }

  function handleComposerChange(value: string, caret: number) {
    setInput(value);
    const slashQuery = slashQueryAt(value, caret);
    if (slashQuery !== null) { setSlash(slashQuery); setSlashIdx(0); setMention(null); return; }
    else if (slash !== null) setSlash(null);
    const at = mentionQueryAt(value, caret);
    if (at !== null) { setMention(at); setMentionIdx(0); void ensureFileList(); }
    else if (mention !== null) setMention(null);
  }

  // A wired skill typed into the composer reads as itself: the draft still
  // holds `/visualise ` — that is what the run is sent — while the textarea
  // shows only the text after it and the lede stands at the head of the line.
  // Everything below that edits the composer therefore works in *body* space
  // and rejoins on the way back into `input`.
  const skillAppearances = useSkillAppearances();
  const ledes = useMemo(() => skillLedes(skills, skillAppearances), [skills, skillAppearances]);
  const { token: skillToken, body: draftBody } = splitSkillToken(input, ledes);
  // A command inside the sentence is drawn by the layer behind the textarea;
  // with none in the draft there is no layer and the textarea draws itself.
  const bodySpans = useMemo(() => draftSpans(draftBody, ledes), [draftBody, ledes]);
  const highlighted = bodySpans.some((s) => s.skill);

  function acceptMention(path: string) {
    const ta = taRef.current;
    const caret = ta ? ta.selectionStart : draftBody.length;
    const before = draftBody.slice(0, caret);
    const at = before.lastIndexOf("@");
    const newBefore = before.slice(0, at) + "@" + path + " ";
    setInput(joinSkillToken(skillToken, newBefore + draftBody.slice(caret)));
    setMention(null);
    requestAnimationFrame(() => { ta?.focus(); ta?.setSelectionRange(newBefore.length, newBefore.length); });
  }

  // Insert a subagent directive at the start of the composer, preserving any
  // text the user already typed after the `@query`.
  function acceptSubagent(label: string) {
    const ta = taRef.current;
    const caret = ta ? ta.selectionStart : draftBody.length;
    const next = `@${label} `;
    setInput(joinSkillToken(skillToken, next + draftBody.slice(caret)));
    setMention(null);
    requestAnimationFrame(() => { ta?.focus(); ta?.setSelectionRange(next.length, next.length); });
  }

  // The menu lists subagents first, then files. Route an absolute index.
  function acceptMentionAt(idx: number) {
    if (idx < subagentMatches.length) { acceptSubagent(subagentMatches[idx].label); return; }
    const path = mentionMatches[idx - subagentMatches.length];
    if (path) acceptMention(path);
  }

  // "Add file" in the + menu just primes an @-mention: append " @" and let the
  // existing mention detection (handleComposerChange) open the file picker.
  function addFileMention() {
    closeModeMenu();
    const next = input.length === 0 ? "@" : input.endsWith(" ") ? input + "@" : input + " @";
    handleComposerChange(next, next.length);
    requestAnimationFrame(() => { const ta = taRef.current; if (ta) { ta.focus(); ta.setSelectionRange(next.length, next.length); } });
  }
  // Browsing the commands appends a `/` the way "Add file" appends an `@`: a
  // draft already typed is a sentence a Skill can still lead, not something to
  // throw away for the sake of opening a menu.
  function openCommandsMenu() {
    closeModeMenu();
    const next = input.length === 0 ? "/" : input.endsWith(" ") ? input + "/" : input + " /";
    handleComposerChange(next, next.length);
    const body = next.length - (skillTokenOf(next, ledes)?.prefix.length ?? 0);
    requestAnimationFrame(() => { const ta = taRef.current; if (ta) { ta.focus(); ta.setSelectionRange(body, body); } });
  }

  // Stage pasted/dropped files through the one set of attachment rules
  // (src/components/ai/attachments.ts): a photo becomes a data URI for a
  // vision-capable model, a document becomes text every model can read, and
  // anything Klide has no wire for is refused by name rather than attached as
  // garbage.
  async function addFiles(files: File[]) {
    if (!canAttachFiles || files.length === 0) return;
    const { attachments, notices } = await stageFiles(files, {
      allowPhotos: photoGate.allowPhotos,
      alreadyStaged: pendingAttachments.length,
      alreadyImageBytes: stagedImageBytes(pendingAttachments),
      readPdf: extractPdfText,
    });
    for (const notice of notices) notify(notice.text, { tone: notice.tone });
    if (attachments.length) setPendingAttachments((prev) => [...prev, ...attachments]);
  }

  // A headless Delegate run takes photos and documents like any model
  // (`delegate/images.rs` hands photos to the CLI). Interactive terminals
  // still take text through their PTY.
  const canAttachFiles = !delegateSession;

  // Vision is a per-model fact, but a blind model no longer refuses a photo
  // on its own: ask Rust who would describe it (the same question Focus's
  // start stage asks), and let the run resolve any photos the chosen model cannot see.
  const [eyes, setEyes] = useState<Eyes | null>(null);
  const eyesSetting = eyesSettingOf(harnessSettings);
  const eyesSettingKey = eyesSetting ? `${eyesSetting.provider}/${eyesSetting.model}` : "";
  useEffect(() => {
    if (modelSupportsVision || !canAttachFiles) {
      setEyes(null);
      return;
    }
    let cancelled = false;
    const blind = () => {
      if (cancelled) return;
      setEyes(null);
      // Keep restored attachments while capabilities are loading. The run
      // reports an unreadable photo; navigation must never erase a draft.
    };
    resolveEyes(provider, model, eyesSetting, workspaceRoot)
      .then((found) => {
        if (cancelled) return;
        if (found) setEyes(found);
        else blind();
      })
      .catch(blind);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, model, modelSupportsVision, canAttachFiles, eyesSettingKey, workspaceRoot]);
  const photoGate = photoGateOf(modelSupportsVision, eyes);

  function onComposerPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length && canAttachFiles) {
      e.preventDefault();
      void addFiles(files);
      return;
    }
    const pasted = canAttachFiles && pasteLongTextAsFile
      ? pastedTextAttachment(e.clipboardData?.getData("text/plain") ?? "", pendingAttachments)
      : null;
    if (pasted) {
      e.preventDefault();
      setPendingAttachments((prev) => [...prev, pasted]);
    }
  }

  function onComposerDrop(e: React.DragEvent<HTMLTextAreaElement>) {
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length && canAttachFiles) {
      e.preventDefault();
      void addFiles(files);
    }
  }

  async function collectAttachments(text: string): Promise<Attachment[]> {
    if (!workspaceRoot) return [];
    const known = new Set(fileList);
    const tokens = [...text.matchAll(/@([^\s@]+)/g)].map((m) => m[1]);
    const paths = [...new Set(tokens)].filter((p) => (fileList.length ? known.has(p) : p.includes("."))).filter((p) => !p.includes("..")).slice(0, 6);
    const out: Attachment[] = [];
    for (const p of paths) {
      try {
        if (!(await workspacePathExists(workspaceRoot, p))) continue;
        let content = await readWorkspaceTextFile(workspaceRoot, p);
        if (content.length > 12000) content = content.slice(0, 12000) + "\n…(truncated)";
        out.push({ path: p, content });
      } catch {}
    }
    return out;
  }

  const lensProjectContext = useMemo(
    () => (providerDelegatesWork ? [] : lensItemsForPrompt(projectContext, input, contextMode)),
    [providerDelegatesWork, projectContext, input, contextMode],
  );
  const activeMode = sideQuestionParent ? "plan" : nextSendMode ?? agentMode;
  const effectiveMode = effectiveModeFor({
    mode: activeMode,
    modelSupportsTools,
    providerDelegatesWork,
  });
  // A CLI in its own terminal has no Run stream to carry the request, so the
  // bridge sends it as an event; the conversation it is about picks it up.
  useEffect(() => {
    if (!delegateSession || !workspaceRoot || remoteMachine || sideQuestionParent || effectiveMode !== "goal") return;
    const off = disabledToolsFor("goal", harnessSettings?.toolOverrides);
    const scope = createListenerScope();
    if (!off.includes("preview_inspect")) scope.add(listen<{ runId: string; inspection: PreviewInspection }>("klide-delegate-inspect", ({ payload: { runId, inspection } }) => {
      if (runId !== currentId || inspection.workspaceRoot !== workspaceRoot || (inspection.action && off.includes("preview_act"))) return;
      void inspectPreview(runId, inspection);
    }));
    if (!off.includes("preview_open")) scope.add(listen<PreviewRequest & { runId: string; workspaceRoot: string }>("klide-delegate-preview", ({ payload }) => {
      if (payload.runId !== currentId || payload.workspaceRoot !== workspaceRoot) return;
      openDesign(true, { url: payload.url, fromAgent: true });
    }));
    return scope.dispose;
  }, [currentId, delegateSession, workspaceRoot, remoteMachine, sideQuestionParent, effectiveMode, harnessSettings?.toolOverrides, openDesign]);
  // + menu: Goal disabled when the model has no tools. The Goal policy
  // (review / auto-accept / full auto) lives in the foot bar, not here.
  const goalDisabled = !!sideQuestionParent || (!modelSupportsTools && !providerDelegatesWork);
  const goalPolicy = goalPolicyOf(requireDiffReview, autoApproveCommands);
  // The gauge's denominator is the window the turn *runs in*, not the model's
  // trained max. For Ollama that is the `num_ctx` Rust sizes per request — a
  // flat working window that grows with the conversation up to the trained
  // window or the user's cap — so a 30k conversation in a 32k window reads as
  // nearly full, not as 23% of 128k. The last settled turn reports the real
  // number; before that the expectation mirrors the Rust rule. Everyone else
  // measures against the model's detected window, which no request can change.
  const ctxOverride = harnessSettings?.contextWindows?.[model];
  const conversationBudget = useMemo(() => conversationTokens(msgs), [msgs]);
  const messageTokens = conversationBudget.total;
  // `contextWindow.ts` reads 0 as "not detected"; `null` is that, typed.
  const effectiveContextLimit = resolveGaugeWindow({
    provider,
    detected: contextLimit ?? 0,
    override: ctxOverride,
    reported: reportedContextWindow,
    estimatedPromptTokens: measuredPromptTokens ?? messageTokens + toolSchemaTokens,
  });
  // A different model, or a different cap, sizes its own window.
  useEffect(() => setReportedContextWindow(null), [provider, model, ctxOverride]);
  // One short clause for the gauge's footer: what sets the window.
  const trainedWindowPhrase = contextLimit !== null ? `up to ${contextSizeLabel(contextLimit)}` : "up to the trained max";
  const contextLimitNote = providerHasContextWindowSetting(provider)
    ? ctxOverride && ctxOverride > 0
      ? `capped at ${contextSizeLabel(ctxOverride)} (num_ctx), ${trainedWindowPhrase}`
      : reportedContextWindow !== null
        ? `${contextSizeLabel(effectiveContextLimit)} window, ${trainedWindowPhrase}`
        : `~${contextSizeLabel(effectiveContextLimit)} window, ${trainedWindowPhrase}`
    : isCustomProvider(provider)
      ? "window set by the server"
      : isLocalProvider
        ? "window set by the local server"
        : "provider's window";
  const effortBudget = provider === "ollama" ? harnessSettings?.effortBudgets?.[model] : undefined;
  const reflectionStorageKey = `klide.reflectionLevel.${panelId ?? "ai-main"}.${provider}.${model}`;
  const [panelReflectionLevel, setPanelReflectionLevel] = useState<string | undefined>(undefined);
  useEffect(() => {
    try {
      const stored = storedReflectionLevel(localStorage.getItem(reflectionStorageKey));
      setPanelReflectionLevel(stored ?? storedReflectionLevel(harnessSettings?.reflectionLevels?.[model]));
    } catch {
      setPanelReflectionLevel(storedReflectionLevel(harnessSettings?.reflectionLevels?.[model]));
    }
  }, [reflectionStorageKey, harnessSettings?.reflectionLevels?.[model], model]);
  // A level saved against another model can be one this pair never offers
  // (`minimal` on a Codex model). Treat it as Auto rather than send a level
  // the provider rejects.
  const reflectionLevel = modelSupportsReflection
    ? reflectionLevelWithin(panelReflectionLevel, modelReflectionLevels)
    : undefined;
  const vibeThinking = provider === "vibe";
  const defaultReflection: ReflectionOption = {
    value: undefined,
    label: vibeThinking ? vibeThinkingLabel(undefined) : "Provider default",
    level: 0,
    desc: "Let the provider use its default effort",
  };
  const reflectionOptions: ReflectionOption[] = [
    ...(vibeThinking ? [] : [defaultReflection]),
    ...modelReflectionLevels.map((level) => ({
      value: level,
      label: vibeThinking ? vibeThinkingLabel(level) : level,
      level: reflectionBarLevel(level, modelReflectionLevels),
      desc: reflectionCaption(level),
    })),
  ];
  const displayedReflectionLevel = reflectionLevel ?? (vibeThinking ? modelDefaultReasoningLevel : undefined);
  const activeReflection = reflectionOptions.find((o) => o.value === displayedReflectionLevel) ?? defaultReflection;
  function selectReflectionLevel(level: string | undefined) {
    if (!modelSupportsReflection) return;
    setPanelReflectionLevel(level);
    try {
      if (level === undefined) localStorage.removeItem(reflectionStorageKey);
      else localStorage.setItem(reflectionStorageKey, level);
    } catch {}
    closeReflectionMenu();
  }
  const toolsAvailableForDraft =
    !providerDelegatesWork && modelSupportsTools;
  const promptContext = useMemo<PromptContext>(
    () => ({ workspaceRoot, stopAfterRejection, skills, projectRules, projectRulesFile, settings: harnessSettings }),
    [workspaceRoot, stopAfterRejection, skills, projectRules, projectRulesFile, harnessSettings],
  );
  const systemPromptForDraft = useMemo(
    () => systemPromptFor(promptContext, { mode: effectiveMode, provider, model, toolsAvailable: toolsAvailableForDraft }),
    [promptContext, effectiveMode, provider, model, toolsAvailableForDraft],
  );

  useEffect(() => {
    let cancelled = false;
    async function countToolSchemas() {
      if (!toolsAvailableForDraft) {
        setToolSchemaTokens(0);
        return;
      }
      const tools = await toolsForMode(effectiveMode);
      if (cancelled) return;
      const disabled = new Set(disabledToolsFor(effectiveMode, harnessSettings?.toolOverrides));
      const activeTools = (tools ?? []).filter((tool) => {
        const name = tool?.function?.name ?? tool?.name;
        return typeof name !== "string" || !disabled.has(name);
      });
      setToolSchemaTokens(estimateTokens(JSON.stringify(activeTools)));
    }
    void countToolSchemas();
    return () => { cancelled = true; };
  }, [effectiveMode, harnessSettings?.toolOverrides, toolsAvailableForDraft]);

  // The window's arithmetic lives in `ai/contextBudget.ts` — values in, values
  // out, and tested. It used to sit inline here, which meant the automatic
  // compaction threshold (and the compaction-marker exclusion that stops it
  // firing in a loop) could only be exercised by mounting the panel against a
  // live stream.
  //
  // Memoized in two halves. The message walk stringifies every tool call in
  // the thread and depends on `msgs` alone; the rest moves with each keystroke
  // of the draft. Unmemoized, the whole walk ran ~28 times a second while a
  // Run streamed and once more per keystroke while the user typed.
  const [artifactOutput, setArtifactOutput] = useState<ArtifactOutput | null>(null);
  useEffect(() => setArtifactOutput(null), [currentId]);
  const skillsPrompt = useMemo(() => enabledSkillsPrompt(skills), [skills]);
  const skillParts = useMemo(() => enabledSkillsPromptParts(skills), [skills]);
  const budget = useMemo(
    () =>
      computeContextBudget({
        msgs,
        messageTokens,
        messageDetails: conversationBudget.details,
        draft: input,
        systemPrompt: systemPromptForDraft,
        skillsPrompt,
        skillParts,
        projectRules,
        lens: lensProjectContext,
        toolSchemaTokens,
        measuredPromptTokens,
        measuredUsageTokens,
        contextLimit: effectiveContextLimit,
        streaming,
      }),
    [
      msgs,
      messageTokens,
      conversationBudget,
      input,
      systemPromptForDraft,
      skillsPrompt,
      skillParts,
      projectRules,
      lensProjectContext,
      toolSchemaTokens,
      measuredPromptTokens,
      measuredUsageTokens,
      effectiveContextLimit,
      streaming,
    ],
  );
  const contextUsed = budget.used;
  const contextRatio = budget.ratio;
  const contextTone = contextToneFor(contextRatio);
  const contextBreakdownRows = budget.breakdown;
  // Rows above the newest compaction marker draw dimmed. One scan per message
  // list, not two per row per render.
  const compactionMarkerIdx = useMemo(() => lastCompactionIndex(msgs), [msgs]);

  const canCompact = canCompactConversation({
    providerDelegatesWork,
    streaming,
    compacting,
    messageCount: msgs.length,
  });

  // One-shot model calls (compaction, memory notes, skill detection) go
  // straight to `ai_chat`, which has no router. An Auto conversation asks the
  // model its turns actually ran on — the origin `RunStarted` stamped; before
  // a first run there is nothing to summarize anyway.
  // Compaction is offered — the gauge shows its mark, the panel its button —
  // once the conversation is half full and there's something to fold.
  const compactOffered = canCompact && contextRatio >= COMPACT_OFFER_RATIO;
  const oneShotProvider = isAutoProvider(provider) ? (conversationSession.originProvider ?? provider) : provider;
  const oneShotModel = isAutoProvider(provider) ? (conversationSession.originModel ?? model) : model;

  async function compactConversation(): Promise<boolean> {
    if (!canCompact) return false;
    setCompacting(true);
    setCompactError(null);
    try {
      const { summary, contextTokens, costUsd } = await invoke<{ summary: string; kept: number; contextTokens: number; costUsd?: number }>("agent_compact_conversation", {
        runId: currentId,
        provider: oneShotProvider,
        model: oneShotModel,
        contextWindow: effectiveContextLimit || null,
      });
      // The marker lands at the end of the transcript, after the turns it
      // keeps — the panel shows it where a reload will.
      const current = msgsRef.current;
      const compactedMessages = current.filter((m) => m.role === "user" || m.role === "assistant").length;
      const compactedToolCalls = current.reduce(
        (n, m) => n + (m.role === "assistant" ? m.toolCalls?.length ?? 0 : 0),
        0,
      );
      const summaryMsg: Msg = {
        role: "system",
        content: `Compacted earlier messages:\n${summary}`,
        compaction: { count: current.length, summary, contextTokens, costUsd: costUsd ?? undefined, source: "manual", messages: compactedMessages, toolCalls: compactedToolCalls },
      };
      const next: Msg[] = [...current, summaryMsg];
      setMsgs(next);
      msgsRef.current = next;
      // Drop the stale measured usage so the gauge falls back to the (now
      // smaller) estimate until the next turn re-measures.
      setMeasuredPromptTokens(null);
      setMeasuredUsageTokens(null);
      setReportedContextWindow(null);
      return true;
    } catch (e) {
      setCompactError(String(e));
      return false;
    } finally {
      setCompacting(false);
    }
  }

  const [conversations, setConversations] = useState<Conversation[]>(() => loadConversations<Conversation>());
  const [historyOpen, setHistoryOpen] = useState(false);
  // Every panel renders the same durable Conversation index. Same-window
  // localStorage writes do not emit the browser's `storage` event, so consume
  // the focused event published by persistConversation and refresh metadata
  // written by sibling panels instead of keeping a stale per-panel copy.
  useEffect(() => {
    const reload = () => setConversations(loadConversations<Conversation>());
    window.addEventListener(CONVERSATIONS_CHANGED_EVENT, reload);
    return () => window.removeEventListener(CONVERSATIONS_CHANGED_EVENT, reload);
  }, []);
  // The run controller owns the turn queue, the live Run attachment and the
  // gate table (see ai/runController.ts); this panel renders its view and
  // hands it decisions. Its dependencies are read through a ref assigned on
  // every render (just before RENDER, once every handler exists), so the
  // controller always acts on this render's props and state — the Goal
  // policy a queued turn dispatches with is the rung as it is *now*, not as
  // it was when the drain loop started.
  const controllerDepsRef = useRef<RunControllerDeps>(null as unknown as RunControllerDeps);
  const [controller] = useState(() => createRunController(() => controllerDepsRef.current));
  const runView = useSyncExternalStore(controller.subscribe, controller.getState);
  const remoteConnectionError = useRemoteRunConnection(nativeRemoteMachine, currentId, () => {
    if (controller.getState().activeRunId !== currentId) controller.attach({ conversationId: currentId, provider });
  });
  // The rung flipped while this conversation's Run works: tell that Run. Full
  // auto answers a command card it has up and silences the ones to come;
  // stepping back down makes it ask again. Nothing to tell on mount — a fresh
  // panel has no live Run — and a Run that settled between the flip and the
  // call is no loss: the next request carries the rung.
  const commandsPolicyToldRef = useRef(commandsAutoApproved);
  useEffect(() => {
    if (commandsPolicyToldRef.current === commandsAutoApproved) return;
    commandsPolicyToldRef.current = commandsAutoApproved;
    const runId = controller.getState().activeRunId;
    if (!runId) return;
    void setRunCommandPolicy({ runId, autoApproveCommands: commandsAutoApproved }).catch(() => {});
  }, [commandsAutoApproved, controller]);
  // The edit half, the same way: auto-accept and full auto apply a diff card
  // that is up and every later edit; back to review, the next edit waits.
  const editsPolicyToldRef = useRef(requireDiffReview);
  useEffect(() => {
    if (editsPolicyToldRef.current === requireDiffReview) return;
    editsPolicyToldRef.current = requireDiffReview;
    const runId = controller.getState().activeRunId;
    if (!runId) return;
    void setRunEditPolicy({ runId, autoApplyEdits: !requireDiffReview }).catch(() => {});
  }, [requireDiffReview, controller]);
  // MLX's port can be up while the model is still cold (false readiness), which
  // makes the first message stream-error. We warm the model on the first send
  // for a given model and remember it here so later sends skip the round-trip;
  // a model switch or a stream error clears it to force a re-warm.
  const mlxWarmedRef = useRef<string | null>(null);

  // Fill in an exact per-message token count for user messages, using the
  // active model's own tokenizer (Ollama / Anthropic) where available. User
  // messages are append-only, so their index is stable once created — we patch
  // by index after verifying the row is still the same message. The seen-set is
  // keyed by index + length + model so a model switch re-counts.
  const tokenCountedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!mayActivateModel({ deferred: modelActivationDeferred, managedLocal: isLocalProvider })) return;
    let cancelled = false;
    msgs.forEach((m, i) => {
      if (m.role !== "user" || m.tokenInfo || !m.content.trim()) return;
      const text = m.content;
      const key = `${i}:${text.length}:${provider}:${model}`;
      if (tokenCountedRef.current.has(key)) return;
      tokenCountedRef.current.add(key);
      void countMessageTokens(provider, model, text)
        .then((info) => {
          if (cancelled) return;
          const cur = msgsRef.current[i];
          if (cur?.role === "user" && cur.content === text && !cur.tokenInfo) {
            const next = [...msgsRef.current];
            next[i] = { ...cur, tokenInfo: info };
            msgsRef.current = next;
            setMsgs(next);
          }
        })
        .catch(() => {});
    });
    return () => {
      cancelled = true;
    };
  }, [msgs, provider, model, modelActivationDeferred, isLocalProvider]);

  function stopCurrentStream() {
    // Stop pressed during warm-up: no harness run exists yet, so flag the
    // pending send to bail once the server is ready (see send()).
    if (serverStarting) cancelledWarmupRef.current = true;
    // Aborts the Run, retires the turn so the drain cannot start another,
    // settles the session and takes every card down — a question whose
    // answer can never arrive, and a diff whose apply can never land.
    controller.stop();
    if (delegateSession) { void stopDelegatePty(delegateSessionId(currentId, provider)); }
  }

  // Switching conversations (or loading one from history) starts a fresh
  // revert scope — the previous run's changes are no longer "what I just did".
  // (Any follower bound to the previous id was dropped by the controller's
  // `leave` on the way here.)
  useEffect(() => {
    runChangedPathsRef.current = new Set();
    setRevertableFiles(0);
  }, [currentId]);

  // One-click undo of every file this run wrote, then re-sync the open editors
  // and workbench to the reverted on-disk state. `revertRunCheckpoints` rolls
  // the run's whole checkpoint set back; the per-file/per-turn granularity
  // still lives in the Mission Control CheckpointPanel.
  async function revertThisRun(files: readonly string[] = []) {
    // The files this mount saw written, plus the ones the result names — after
    // a restart or a reopen only the result knows them.
    const paths = Array.from(new Set([...runChangedPathsRef.current, ...files]));
    const count = paths.length;
    if (count === 0 || reverting) return;
    // The Undo button on the result card is a two-step ConfirmButton, so this
    // path is only reached on the second click.
    setReverting(true);
    try {
      await revertRunCheckpoints(currentId);
      runChangedPathsRef.current = new Set();
      setRevertableFiles(0);
      setCheckpointsVersion((v) => v + 1);
      for (const p of paths) onFileWritten?.(p);
      onWorkspaceChanged?.();
    } catch (e) {
      console.error("Failed to revert run:", e);
      notify(`Couldn't revert the run's changes: ${e instanceof Error ? e.message : String(e)}`, { tone: "error" });
    } finally {
      setReverting(false);
    }
  }

  // File edits are already on disk by the time the run finishes. Accepting
  // them consumes the rollback checkpoints without touching those files, so a
  // later turn's Revert can never reach back across this accepted boundary.
  async function acceptThisRunChanges() {
    if (revertableFiles === 0 || streaming || reverting || acceptingChanges) return;
    setAcceptingChanges(true);
    try {
      await acceptRunCheckpoints(currentId);
      runChangedPathsRef.current = new Set();
      setRevertableFiles(0);
      setCheckpointsVersion((v) => v + 1);
    } catch (e) {
      console.error("Failed to accept run changes:", e);
      notify(`Couldn't accept the modifications: ${e instanceof Error ? e.message : String(e)}`, { tone: "error" });
    } finally {
      setAcceptingChanges(false);
    }
  }

  const scrollRef = useRef<HTMLDivElement>(null);
  type TranscriptWindow = { id: string; start: number | null; end?: number | null; place?: ReadingPlace };
  // A conversation opens where it was left, and at its end otherwise.
  const openingWindow = (): TranscriptWindow => {
    const place = readingPlace(currentId, msgs);
    return place ? { id: currentId, start: place.start, end: place.end, place } : { id: currentId, start: null };
  };
  const [transcriptWindow, setTranscriptWindow] = useState(openingWindow);
  // How many messages the conversation came with. Those are history: only what
  // arrives after them makes an entrance (`data-settled`, tokens.css).
  const [opened, setOpened] = useState({ id: currentId, count: msgs.length });
  if (transcriptWindow.id !== currentId) {
    setTranscriptWindow(openingWindow());
    setOpened({ id: currentId, count: msgs.length });
  }
  const recentTranscriptStart = useMemo(() => transcriptWindowStart(msgs), [msgs]);
  const ownWindow = transcriptWindow.id === currentId ? transcriptWindow : null;
  const windowStart = Math.min(ownWindow?.start ?? recentTranscriptStart, recentTranscriptStart);
  const windowEnd = Math.min(ownWindow?.end ?? msgs.length, msgs.length);
  const place = ownWindow?.place;
  // A switch draws what fills the screen, so the conversation is there at once.
  // The rest of the window is drawn around it a moment later.
  const [drawnId, setDrawnId] = useState<string | null>(null);
  const opensOn = useMemo(() => {
    if (drawnId === currentId || delegateSession || (ownWindow?.start != null && !place)) return null;
    const screen = place ? transcriptScreen(msgs, place.message, windowStart, windowEnd)
      : { start: transcriptTailStart(msgs, windowStart), end: windowEnd };
    return screen.start > windowStart || screen.end < windowEnd ? screen : null;
  }, [msgs, drawnId, currentId, delegateSession, ownWindow?.start, place, windowStart, windowEnd]);
  const screenOnly = opensOn !== null;
  const transcriptStart = opensOn?.start ?? windowStart;
  const transcriptEnd = opensOn?.end ?? windowEnd;
  // When even that one screen is a big one, it is drawn a beat after the
  // switch, behind a skeleton: the switch paints at once, and the transcript
  // renders in a transition the next click can interrupt.
  const heavyTranscript = useMemo(() => {
    let chars = 0;
    for (let i = transcriptStart; i < transcriptEnd; i++) {
      const content = msgs[i]?.content;
      if (typeof content === "string") chars += content.length;
    }
    return isHeavyTranscript(transcriptEnd - transcriptStart, chars);
  }, [msgs, transcriptStart, transcriptEnd]);
  const showSkeleton = heavyTranscript && drawnId !== currentId && !delegateSession;
  useEffect(() => {
    if (drawnId === currentId) return;
    if (!showSkeleton) {
      if (!screenOnly) {
        setDrawnId(currentId);
        return;
      }
      const timer = window.setTimeout(() => {
        const row = scrollRef.current?.querySelector<HTMLElement>("[data-conversation-message]");
        beforeRest.current = row ? { id: currentId, index: Number(row.dataset.conversationMessage), at: placeInThread(row) } : null;
        startTransition(() => setDrawnId(currentId));
      }, SWITCH_MS + 50);
      return () => window.clearTimeout(timer);
    }
    // Two frames: the skeleton paints first.
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => startTransition(() => setDrawnId(currentId)));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [currentId, drawnId, showSkeleton, screenOnly]);
  const skeletonShownRef = useRef(false);
  useLayoutEffect(() => {
    if (showSkeleton) {
      skeletonShownRef.current = true;
      return;
    }
    if (!skeletonShownRef.current) return;
    skeletonShownRef.current = false;
    // The real transcript replaced the skeleton: land on its tail, and let it
    // arrive softly rather than snap over the placeholder.
    const el = scrollRef.current;
    if (!el) return;
    if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    if (typeof el.animate === "function" && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      el.animate([{ opacity: 0.4 }, { opacity: 1 }], { duration: 200, easing: "cubic-bezier(0.32, 0.72, 0, 1)" });
    }
  }, [showSkeleton]);
  const conversationSearchRef = useRef<ConversationSearchHandle>(null);
  const messageReveal = useConversationReveal(currentId, msgs, scrollRef, !delegateSession && (!!fill || visible));
  function revealConversationMessage(index: number, match?: ConversationMatch) {
    const owner = toolPairing.claimed.get(index) ?? index;
    const range = rangeAroundMessage(msgs, owner);
    stickToBottomRef.current = false;
    setStickToBottom(false);
    prependScroll.current = null;
    setTranscriptWindow({ id: currentId, start: range.start, end: range.end < msgs.length ? range.end : null });
    setOpenToolRuns(previous => {
      const next = new Set(previous);
      for (const run of toolRuns) {
        if ((owner >= run.start && owner < run.end) || (run.answer === owner && match?.field === "Reasoning")) next.add(run.start);
      }
      return next;
    });
    messageReveal.reveal(owner, match);
  }
  const prependScroll = useRef<{ id: string; index: number; offset: number } | null>(null);
  /** Where the first message drawn stood in the thread, before the rest came in around it. */
  const beforeRest = useRef<{ id: string; index: number; at: number } | null>(null);
  /** The place already scrolled to, so that a later draw leaves the reader alone. */
  const placed = useRef<ReadingPlace | undefined>(undefined);
  const messageRow = (index: number) =>
    scrollRef.current?.querySelector<HTMLElement>(`[data-conversation-message="${index}"]`) ?? null;
  /** How far a row stands below the view's top edge. The chat may be in the
   *  middle of growing into place, which rects count and scrolling does not. */
  const belowTop = (row: HTMLElement) => {
    const el = scrollRef.current!, view = el.getBoundingClientRect();
    return (row.getBoundingClientRect().top - view.top) / (view.width / el.offsetWidth || 1);
  };
  /** How far down the whole thread it stands, wherever that is scrolled to. */
  const placeInThread = (row: HTMLElement) => belowTop(row) + scrollRef.current!.scrollTop;
  // Left at its end, the place kept before is forgotten.
  keepPlace.current = () => {
    const el = scrollRef.current;
    if (!el || delegateSession || showSkeleton) return;
    const rows = stickToBottomRef.current || el.clientHeight === 0 ? []
      : Array.from(el.querySelectorAll<HTMLElement>("[data-conversation-message]"));
    // The last one to start at or above the top edge: the one being read.
    const row = rows.filter((r) => belowTop(r) <= 1).pop() ?? rows[0];
    keepReadingPlace(currentId, msgs, row ? {
      message: Number(row.dataset.conversationMessage),
      offset: belowTop(row),
      start: windowStart,
      end: windowEnd < msgs.length ? windowEnd : null,
    } : null);
  };
  useLayoutEffect(() => () => keepPlace.current(), []);

  // A conversation is there at once: for a moment, nothing in the panel makes an
  // entrance. Its cards and gutters come in over a few commits, so every one is
  // looked at. A new conversation has nothing to be there yet, and keeps its own.
  const openedAt = useRef(0);
  useLayoutEffect(() => { openedAt.current = performance.now(); }, [currentId]);
  useLayoutEffect(() => {
    if (opened.count > 0 && performance.now() - openedAt.current < SWITCH_MS + 50) settle(canvasRef.current?.parentElement);
  });

  // Restore before paint; native anchoring is disabled on this scroller so it
  // cannot compensate for the same prepend a second time.
  useLayoutEffect(() => {
    const anchor = prependScroll.current;
    prependScroll.current = null;
    const before = beforeRest.current;
    beforeRest.current = null;
    const el = scrollRef.current;
    const opening = place && placed.current !== place ? messageRow(place.message) : null;
    if (anchor?.id === currentId && el) {
      const row = messageRow(anchor.index);
      if (row) el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset;
    } else if (el && opening) {
      const to = placeInThread(opening) - place!.offset;
      el.scrollTop = to;
      // Too little below it to reach: draw the rest before this is painted.
      if (screenOnly && el.scrollTop < to - 1) setDrawnId(currentId);
      else placed.current = place;
    } else if (el && before?.id === currentId) {
      // What comes in around the screen moves nothing on it.
      const row = messageRow(before.index);
      if (row) el.scrollTop += placeInThread(row) - before.at;
    } else if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      // The tail was meant to fill the view. Where it does not, the rest comes
      // now, before anything is painted, or it would push the text down later.
      if (screenOnly && !showSkeleton && el.scrollHeight <= el.clientHeight) setDrawnId(currentId);
    }
  }, [currentId, transcriptStart, transcriptEnd, showSkeleton]);

  function showEarlierMessages() {
    const el = scrollRef.current;
    if (!el || transcriptStart === 0) return;
    const top = el.getBoundingClientRect().top;
    const anchor = Array.from(el.querySelectorAll<HTMLElement>("[data-conversation-message]"))
      .find(row => row.getBoundingClientRect().bottom > top);
    prependScroll.current = anchor ? { id: currentId, index: Number(anchor.dataset.conversationMessage), offset: anchor.getBoundingClientRect().top - top } : null;
    stickToBottomRef.current = false;
    setStickToBottom(false);
    messageReveal.clear();
    const start = transcriptWindowStart(msgs, TRANSCRIPT_PAGE_TURNS, transcriptStart);
    const end = transcriptWindowEnd(msgs, start);
    setTranscriptWindow({ id: currentId, start, end: end < msgs.length ? end : null });
  }
  const taRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!sideQuestion || !visible) return;
    const frame = requestAnimationFrame(() => taRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [sideQuestion?.parentId, visible]);
  // The same element as taRef, in state: the skill lede reads the textarea's
  // own metrics, and a ref doesn't re-render when it lands.
  const [taEl, setTaEl] = useState<HTMLTextAreaElement | null>(null);
  // Room the skill lede takes on the first line, measured by the lede itself.
  const [ledeIndent, setLedeIndent] = useState(0);
  // ↑ / ↓ in the composer walk this conversation's own prompts (the rule lives
  // in ai/promptHistory.ts). Refs, not state: a browse must not re-render the
  // panel, and the walk reads its position inside the same keystroke that
  // moves it. `historyDraft` holds the half-written message stashed on the way
  // back, returned when ↓ walks past the newest prompt.
  const historyIndexRef = useRef<number | null>(null);
  const historyDraftRef = useRef("");
  const promptHistory = useMemo(() => promptHistoryEntries(msgs), [msgs]);
  const lastInsertion = useRef<number | null>(null);
  useEffect(() => {
    if (!composerInsertion || lastInsertion.current === composerInsertion.id) return;
    lastInsertion.current = composerInsertion.id;
    setInput(current => `${current}${current.trim() ? "\n\n" : ""}${composerInsertion.text}\n`);
    taRef.current?.focus();
    onComposerInsertionConsumed?.();
  }, [composerInsertion, onComposerInsertionConsumed]);
  // ⌘L in the editor: its lines join the message being written.
  const pinnedSelection = usePinnedSelection();
  useEffect(() => {
    if (!pinnedSelection || !visible) return;
    const taken = takePinnedSelection(workspaceRoot);
    if (!taken) return;
    const { attachment } = taken;
    if (delegateSession) {
      // The CLI's own terminal: typed into its prompt, never submitted.
      if (attachment) {
        writeDelegatePty(delegateSessionId(currentId, provider), terminalReference(attachment.path, provider))
          .catch((error) => notify(`Couldn't add the selection: ${errMessage(error)}`, { tone: "error" }));
      }
      conversationRef.current?.querySelector<HTMLElement>(".xterm-helper-textarea")?.focus();
      return;
    }
    if (attachment) setPendingAttachments((prev) => [...prev.filter((a) => a.path !== attachment.path), attachment]);
    taRef.current?.focus();
  }, [pinnedSelection, visible, delegateSession, workspaceRoot, setPendingAttachments, currentId, provider]);
  const historyRef = useRef<HTMLDivElement>(null);

  // Smart auto-scroll: only follow the latest token when the user is
  // already at (or within a few pixels of) the bottom. If they've scrolled
  // up to read earlier context, new tokens don't yank them back — the
  // panel surfaces a "Jump to latest" pill instead. We use a ref for the
  // sticky flag (no re-render on every scroll event) and a state mirror
  // (drives the pill's visibility).
  //
  // The flag is forced to true at every "the user is at the start of
  // something new" boundary: new user message, new assistant turn, a
  // conversation opened at its end. See `forceStickToBottom` below.
  const STICK_THRESHOLD_PX = 48;
  const stickToBottomRef = useRef(!place);
  const [stickToBottom, setStickToBottom] = useState(!place);
  const [todoDockHeight, setTodoDockHeight] = useState(0);
  // In Focus the plan is an island at the canvas' top-right; while it is up
  // the conversation column is centred in the space to its left instead of
  // under it (see `focusGutterLeft` / `focusGutterRight`).
  const [planSlot, setPlanSlot] = useState<TodoStripSlot>("none");
  const [observerSidebarTarget, setObserverSidebarTarget] = useState<HTMLDivElement | null>(null);
  const [githubPresence, setGithubPresence] = useState({ runId: "", present: false });
  const onGithubPresence = useCallback((runId: string, present: boolean) => {
    setGithubPresence(previous => previous.runId === runId && previous.present === present ? previous : { runId, present });
  }, []);

  function followTail() {
    messageReveal.clear();
    setTranscriptWindow({ id: currentId, start: null });
    stickToBottomRef.current = true;
    setStickToBottom(true);
  }

  function forceStickToBottom() {
    followTail();
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  function updateStickFromScroll() {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isStuck = transcriptEnd === msgs.length && distanceFromBottom <= STICK_THRESHOLD_PX;
    // A reader's window stays put while new exchanges arrive below it.
    if (!isStuck && !screenOnly && transcriptWindow.start === null) {
      setTranscriptWindow({ id: currentId, start: transcriptStart });
    }
    if (stickToBottomRef.current !== isStuck) {
      stickToBottomRef.current = isStuck;
      setStickToBottom(isStuck);
    }
  }

  // There is deliberately no `msgsRef.current = msgs` effect here. Every
  // mutation already goes through `transitionConversation`, which advances the
  // ref synchronously — ahead of the React commit, on purpose, because the run
  // callbacks are async and need the latest array before React has rendered it.
  // Mirroring the *rendered* `msgs` back into the ref could therefore only ever
  // move it backwards, and a rewound ref is not a cosmetic lag: the turn
  // driver's region splice compares the array it is handed against the rows it
  // last projected, by reference, and detaches for the rest of the run when
  // they disagree. That is one way a run's final answer ends up on disk and
  // never on screen.

  // Restoration itself is synchronous and atomic in Conversation Session. This
  // mount-only effect reconnects the restored identity to its run, if it has
  // one. Intentionally only the *initial* conversation matters — subsequent
  // edits (loadConversation, newConversation) follow their own.
  useEffect(() => {
    const restored = conversationSessionRef.current;
    controller.attach({ conversationId: restored.conversationId, provider: restored.provider });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Clear any pending auto-save notice when the panel unmounts (timer would
  // otherwise fire setState on a dead component). Also let go of the Run —
  // it keeps going in Rust and the next mount reattaches fresh.
  useEffect(() => () => {
    if (autoMemoryTimerRef.current !== null) {
      clearTimeout(autoMemoryTimerRef.current);
      autoMemoryTimerRef.current = null;
    }
    controller.leave("unmount");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function newConversation() {
    if (delegateSession) { void stopDelegatePty(delegateSessionId(currentId, provider)); }
    setHistoryOpen(false);
    // Mark the previous chat as done on the run board so a "new chat" doesn't
    // leave a stale "running" row — unless it really is still running, which it
    // now can be: starting a fresh chat leaves the previous agent working.
    // Leaving retires the turn, drops the queue and every card (a fresh chat
    // must not inherit the previous turn's question), and settles the session.
    const leaving = controller.leave("new");
    if (leaving.settle) settleKlideConvo(currentId);
    const nid = genId();
    setModelActivationDeferred(false);
    manuallyInspectedModelRef.current = null;
    transitionConversation({ type: "fresh-started", conversationId: nid, branch: workspaceBranch });
    setMeasuredPromptTokens(null);
    setMeasuredUsageTokens(null);
    setReportedContextWindow(null);
    setCompactError(null);
    // The auto-save notice belongs to the previous conversation — clear it
    // so the fresh chat starts on a clean slate.
    if (autoMemoryTimerRef.current !== null) {
      clearTimeout(autoMemoryTimerRef.current);
      autoMemoryTimerRef.current = null;
    }
    setAutoMemoryNotice(null);
    // Fresh id per chat — the prior "reset to panelId" pattern was
    // re-threading the previous transcript into the new run via the
    // agent harness's replay path, so "new conversation" silently
    // inherited the old one's memory. The first conversation in a
    // panel is restored through Conversation Session, while every subsequent
    // chat gets its own transcript identity. The fresh identity was persisted
    // by the `fresh-started` transition above, so a view switch cannot rotate
    // it again before the first Run starts.
  }

  // Focus-home handoff: the hero composer's text arrives as `initialMessage`.
  // Two-phase on purpose — `newConversation()` mints the fresh conversation id
  // via state, so the actual send waits one render for that id to commit
  // before going through the normal composer path (warmup, modes, queueing).
  const [pendingHeroSend, setPendingHeroSend] = useState<{
    text: string;
    attachments: Attachment[];
    mode?: AgentMode;
  } | null>(null);
  const consumedInitialMessageRef = useRef<string | null>(null);
  // Read at consumption time rather than through the effect's deps: the
  // attachments arrive in the same render as the text, and re-running on a new
  // array identity would re-send the same opening turn.
  const initialAttachmentsRef = useRef<Attachment[]>([]);
  initialAttachmentsRef.current = initialAttachments ?? [];
  useEffect(() => {
    const text = initialMessage?.trim() ?? "";
    const staged = initialAttachmentsRef.current;
    // An attachment-only handoff is a real turn — a dropped screenshot with no
    // words — so the guard is "nothing at all", not "no text".
    if (!text && staged.length === 0) return;
    const receipt = `${text}::${staged.map((a) => a.path).join("|")}`;
    if (consumedInitialMessageRef.current === receipt) return;
    consumedInitialMessageRef.current = receipt;
    onInitialMessageConsumed?.();
    if (msgsRef.current.length > 0) newConversation();
    // The hero composer showed the host's pair, so the new task starts on it —
    // not on whatever this panel's session last held behind the hero.
    if (hostProvider && (hostProvider !== conversationSessionRef.current.provider || (hostModel && hostModel !== conversationSessionRef.current.model))) {
      // App moves the hero's pair together, so its model belongs to its Provider.
      const model = hostModel || switchModelForProvider(hostProvider);
      transitionConversation({ type: "configured", provider: hostProvider, model });
      if (panelId) localStorage.setItem(`klide.provider.${panelId}`, hostProvider);
    }
    setPendingHeroSend({ text, attachments: staged, mode: initialMode ?? undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialMessage, initialAttachments]);
  useEffect(() => {
    if (pendingHeroSend === null) return;
    const turn = pendingHeroSend;
    setPendingHeroSend(null);
    // A first message for a Remote machine: ask for the new conversation to be
    // placed there; Rust places it when the start reaches it, and its Run host
    // runs Claude Code or Kit with the message as its task. The user line is
    // kept so the conversation is saved and named like any other.
    const session = conversationSessionRef.current;
    if (hostMachine) {
      if (!isRemoteProvider(session.provider)) {
        notify("This agent cannot run on the chosen machine.", { tone: "warn" });
        returnToDraft(turn);
        return;
      }
      requestConversationMachine(session.conversationId, hostMachine);
    }
    void sendOrReturn({ origin: "first-message", ...turn });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingHeroSend]);

  // Race "ask both" handoff: a follow-up for the CURRENT conversation. Goes
  // through the normal composer path (send → enqueue → drain), so if the
  // racer's externally-started run is still streaming the turn waits its
  // turn in the queue instead of racing it.
  const consumedFollowUpRef = useRef<number>(0);
  useEffect(() => {
    if (!followUpMessage || consumedFollowUpRef.current === followUpMessage.nonce) return;
    consumedFollowUpRef.current = followUpMessage.nonce;
    const text = followUpMessage.text.trim();
    onFollowUpConsumed?.();
    if (!text) return;
    void sendOrReturn({ origin: "follow-up", text });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followUpMessage]);

  // Messages other agents have queued for this thread that its Run has not
  // taken in yet — read from the journal, refreshed on its change event, so
  // they show here the moment they are sent rather than at the next turn.
  const { pending: pendingInbox, senders: previousSenders, index: peerIndex } = useCoordinationInbox(workspaceRoot, currentId,
    visible && !streaming && !remoteConnectionError && !remoteQuestionBlock(provider, "question")
      ? nativeRemoteMachine : null);
  const { participants: coordinationPeers, waiting: waitingInbox } = useMemo(() =>
    inboxPresentation(msgs, currentId, pendingInbox, previousSenders, !!nativeRemoteMachine),
    [msgs, currentId, pendingInbox, previousSenders, nativeRemoteMachine]);

  // Write a structured memory note to .klide/memory/. Delegates to
  // summarizeAndHandoff so the prompt + parsing live in one place; we
  // just feed it the conversation + show the user a transient state.
  async function runSummarize() {
    if (!workspaceRoot || summarizing || msgs.length === 0) return;
    setSummarizing(true);
    try {
      const entry = await summarizeAndHandoff({
        workspaceRoot,
        provider: oneShotProvider,
        model: oneShotModel,
        mode: normalizeAgentMode(agentMode),
        msgs,
        runId: null,
        status: null,
      });
      onMemoryWritten?.({ relPath: entry.relPath, title: entry.title });
    } catch (err) {
      // The Summarize button sits in the header with no slot for an
      // inline error — log to the console for the curious user and let
      // the icon's title attribute carry a one-line message on hover.
      // (A toast/notice system would be the right place for this, but
      // it's not in scope for v1.)
      console.error("Summarize failed:", err);
    } finally {
      setSummarizing(false);
    }
  }

  // Quiet learning: one bounded extraction after meaningful tool work or an
  // explicit correction. Zero lessons is normal. Durable writes require review.
  async function runAutoSummarize(turn: QueuedTurn) {
    if (remoteMachine || !workspaceRoot || summarizing) return;
    const snapshot = msgsRef.current;
    if (snapshot.length < 2 || normalizeAgentMode(turn.mode) === "chat") return;
    const lastUserIndex = snapshot.map((m) => m.role).lastIndexOf("user");
    const recent = snapshot.slice(Math.max(0, lastUserIndex));
    const lastUser = [...recent].reverse().find((m) => m.role === "user");
    const explicitSignal = /remember|always|never|prefer|instead|correction|decid|souviens|toujours|jamais|préfère/i.test(lastUser?.content ?? "");
    const toolWork = recent.some((m) => m.role === "assistant" && (m.toolCalls?.length ?? 0) > 0);
    if (!explicitSignal && !toolWork) return;
    setSummarizing(true);
    try {
      // Reviewable memory: generate the note but DON'T write it. It joins the
      // review inbox; the user keeps / edits / skips it in Foundations before
      // it becomes durable. The manual "Summarize" action still writes directly.
      // The note is written by the model that ran the turn; on Auto that is
      // the origin the run stamped, not the picker's sentinel.
      const origin = conversationSessionRef.current;
      const captureWorkspace = workspaceRoot;
      const captureRunId = currentId;
      const notes = await generateMemoryLessons({
        workspaceRoot,
        provider: isAutoProvider(turn.provider) ? (origin.originProvider ?? turn.provider) : turn.provider,
        model: isAutoProvider(turn.provider) ? (origin.originModel ?? turn.model) : turn.model,
        mode: normalizeAgentMode(turn.mode),
        msgs: snapshot,
        runId: currentId,
        status: "done",
      });
      if (notes.length === 0) return;
      // The inbox drops what is already known, dismissed or over capacity.
      for (const { why, evidence, ...note } of notes) {
        await proposeFromConversation(captureWorkspace, {
          title: note.title, kind: note.kind, notes: note.notes, why, quote: evidence,
          runId: captureRunId, provider: note.provider, model: note.model, mode: note.mode,
        });
      }
      // Pending count in the Memory entry point is the only notification.
    } catch (err) {
      console.error("Auto-summarize failed:", err);
    } finally {
      setSummarizing(false);
    }
  }

  // Detect a reusable pattern in the current conversation and write a
  // SKILL.md to .klide/skills/. Two model calls (classify, then draft);
  // the file loader picks the new skill up on the next refresh.
  async function runGenerateSkill() {
    if (!workspaceRoot || generatingSkill || msgs.length < 2) return;
    setGeneratingSkill(true);
    try {
      const skill = await detectAndGenerateSkill({
        workspaceRoot,
        provider: oneShotProvider,
        model: oneShotModel,
        mode: normalizeAgentMode(agentMode),
        msgs,
      });
      if (skill) {
        onSkillGenerated?.({ relPath: skill.relPath, name: skill.name });
      } else {
        // No reusable pattern detected — surface to the console + tooltip.
        console.info("No reusable pattern detected for this session.");
      }
    } catch (err) {
      console.error("Generate skill failed:", err);
    } finally {
      setGeneratingSkill(false);
    }
  }

  /** A panel coming back mounts on its conversation and is then told to open it. */
  const loadedOnce = useRef(false);
  function loadConversation(c: Conversation) {
    setHistoryOpen(false);
    // Re-selecting the thread already on screen while its run is streaming
    // here must not re-adopt it: detaching would drop the one channel that
    // carries token deltas (the reattach broadcast is structural events
    // only), freezing the view between tool calls until whole messages land.
    // The click asked for exactly what is showing — jump to the tail and out.
    if (
      !shouldReadoptConversation({
        sameConversation: c.id === conversationSessionRef.current.conversationId,
        followingLiveRun: controller.getState().activeRunId !== null,
      })
    ) {
      forceStickToBottom();
      return;
    }
    // Opening another thread used to abort whatever this one was running —
    // clicking a sibling row in the rail silently killed a working agent. The
    // run is left alone now; only this panel's subscription to it ends — with
    // its queue and its cards (loaded history can't have a live Q&A pending).
    controller.leave("load");
    // Adopting history must not become an implicit model request. The saved
    // Provider/model pair is shown immediately, but inspection + warm-up wait
    // for the first real send from this transcript.
    setModelActivationDeferred(true);
    manuallyInspectedModelRef.current = null;
    transitionConversation({ type: "resumed", conversation: c });
    // Keep the host's panel record aligned with the atomically adopted
    // Conversation configuration.
    if (c.provider && c.provider !== provider) {
      if (panelId) localStorage.setItem(`klide.provider.${panelId}`, c.provider);
      onProviderChange?.(c.provider);
    }
    // The session may have picked a model the thread did not record (a
    // Provider change with no model of its own), so the host follows what was
    // adopted, not what the record said.
    const adoptedModel = conversationSessionRef.current.model;
    if (adoptedModel && adoptedModel !== model) onModelChange(adoptedModel);
    // Explicit resume is intent to continue this Conversation across a
    // remount; the `resumed` transition above persisted that binding.
    // No usage stored with history → estimate until this chat's next turn.
    setMeasuredPromptTokens(null);
    setMeasuredUsageTokens(null);
    setReportedContextWindow(null);
    setCompactError(null);
    // Drop the previous chat's auto-save notice so the loaded history
    // doesn't display a stale "Auto-saved" pill.
    if (autoMemoryTimerRef.current !== null) {
      clearTimeout(autoMemoryTimerRef.current);
      autoMemoryTimerRef.current = null;
    }
    setAutoMemoryNotice(null);
    // It opens where it was left, or at its end when messages came in since or
    // it was left there. Opening the one already on screen asks for its end.
    const again = c.id === currentId && loadedOnce.current;
    loadedOnce.current = true;
    if (again || !readingPlace(c.id, conversationSessionRef.current.messages)) followTail();
    else {
      messageReveal.clear();
      stickToBottomRef.current = false;
      setStickToBottom(false);
    }
    // The adopted thread may itself have a run still going — one you started
    // here and walked away from, or one another panel left behind. Pick its
    // live stream back up rather than showing the transcript as it stood when
    // you left.
    controller.attach({ conversationId: c.id, provider: c.provider ?? provider });
  }

  function deleteConversation(id: string, e: ReactMouseEvent) {
    e.stopPropagation();
    // Deletion is another whole-index write, so base it on the durable store
    // rather than this panel's possibly stale rendered copy. Forgetting it
    // publishes the deletion, and the listener below is what lets go of the
    // thread if it is the one this panel is showing — the same path the rail
    // and Settings storage take, so there is one reaction, not three.
    setConversations(forgetStoredConversation(id));
    deleteKlideConvo(id);
  }

  // The thread this panel is showing was deleted — here, from the rail, or
  // from Settings storage. Start fresh rather than keep rendering a snapshot
  // that the next persist would quietly write back into history. Read through
  // a ref so the subscription is made once yet always sees the live identity.
  const onConversationDeletedRef = useRef<(deletedId: string) => void>(() => {});
  onConversationDeletedRef.current = (deletedId) => {
    if (deletedId !== currentId) return;
    // The same leave as a new chat: a live Run's events must not keep landing
    // in the fresh conversation, and its cards go with it.
    controller.leave("deleted");
    const nid = genId();
    transitionConversation({ type: "fresh-started", conversationId: nid, branch: workspaceBranch });
    setMeasuredPromptTokens(null);
    setMeasuredUsageTokens(null);
    setReportedContextWindow(null);
  };
  useEffect(() => {
    const onDeleted = (event: Event) => {
      const detail = (event as CustomEvent<ConversationDeletedDetail | undefined>).detail;
      if (detail) onConversationDeletedRef.current(detail.conversationId);
    };
    window.addEventListener(CONVERSATION_DELETED_EVENT, onDeleted);
    return () => window.removeEventListener(CONVERSATION_DELETED_EVENT, onDeleted);
  }, []);

  // Only auto-scroll on token updates when the user is at the bottom.
  // The ref read is intentional — we don't want a state dependency here,
  // which would re-arm the effect on every scroll event and create a
  // feedback loop. See the `stickToBottomRef` block above.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nextHeight = el.scrollHeight;
    if (stickToBottomRef.current) el.scrollTo({ top: nextHeight });
  }, [msgs]);

  // The todo strip docks *over* the bottom of this list, so the list pads its
  // foot by the strip's height (see the scroll container's padding) — the last
  // message can always scroll clear of it. When that height changes, a reader
  // who was at the bottom stays there.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottomRef.current) el.scrollTo({ top: el.scrollHeight });
  }, [todoDockHeight]);

  // Load a resumed conversation from Mission Control. After loading, ping
  // the parent so it can clear `resumeConversation` — otherwise re-clicking
  // the same run from Mission Control is a no-op (the effect would bail
  // on the same id).
  const prevResumeRef = useRef<string | null>(null);
  useEffect(() => {
    if (resumeConversation && resumeConversation.id !== prevResumeRef.current) {
      prevResumeRef.current = resumeConversation.id;
      loadConversation(resumeConversation);
      onResumeConsumed?.();
    }
    if (!resumeConversation) prevResumeRef.current = null;
  }, [resumeConversation, onResumeConsumed]);

  // Drain the App-level "spawn me a new panel" queue entry on mount, after
  // the initial provider + resume/task have been wired through. Fires once.
  const initialDrainedRef = useRef(false);
  useEffect(() => {
    if (initialDrainedRef.current) return;
    if (!initialProvider) return;
    initialDrainedRef.current = true;
    onInitialConsumed?.();
    // Intentional: only the *presence* of initialProvider matters. Subsequent
    // edits should not re-fire the consume callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialProvider]);

  // Grow the composer with what is typed into it — but never from a
  // measurement taken while the box has no width to measure in. Two rules,
  // both learned from a composer that came up at its 160px cap and stayed
  // there: an EMPTY composer is never measured (WebKit lays the placeholder
  // out inside the box, so in a narrow pane the placeholder wraps and the
  // "content" height is the placeholder's, not the caret's — `rows={1}` and
  // the min-height own that case), and a box that has not been laid out yet
  // is left alone until it has been. The old effect re-ran only on `input`,
  // so one bad measurement was permanent.
  const autosizeComposer = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    if (ta.value === "") {
      ta.style.height = "";
      return;
    }
    if (ta.clientWidth === 0) return;
    ta.style.height = "auto";
    // A long paste grows the box up to 40% of the window (never below the
    // old 160px) before it scrolls, so the text you pasted is readable.
    const cap = Math.max(160, Math.round(window.innerHeight * 0.4));
    ta.style.height = `${Math.min(ta.scrollHeight, cap)}px`;
  }, []);

  useEffect(() => {
    autosizeComposer();
  }, [input, autosizeComposer]);

  // A composer whose pane changes width has to be re-measured: the same text
  // wraps to a different number of lines in a Focus half than it did in the
  // full canvas. Width only — reacting to the height we just set ourselves
  // would be a loop.
  useEffect(() => {
    const ta = taRef.current;
    if (!ta || typeof ResizeObserver === "undefined") return;
    let lastWidth = ta.clientWidth;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      if (width === lastWidth) return;
      lastWidth = width;
      autosizeComposer();
    });
    observer.observe(ta);
    return () => observer.disconnect();
  }, [autosizeComposer]);

  const hasUnsentDraft = !!input || pendingAttachments.length > 0;
  useEffect(() => {
    if (!hasUnsentDraft) return;
    persistConversationSessionBinding(panelId ?? "ai-main", conversationSessionRef.current);
    if (msgsRef.current.length === 0) {
      const snapshot = snapshotConversationSession(conversationSessionRef.current, Date.now(), input || pendingAttachments[0]?.path);
      if (snapshot) setConversations(persistConversation(snapshot));
    }
  }, [currentId, hasUnsentDraft, panelId]);
  const unsentTitle = msgs.length === 0 ? input || pendingAttachments[0]?.path || "" : "";

  // Persist the conversation — debounced (trailing). Streaming commits a new
  // session object every ~50 ms, and each persist is a full index round-trip
  // (JSON.parse + stringify of up to 100 conversations) on the main thread;
  // only the last commit in a burst matters. The unmount flush below covers
  // a panel that goes away inside the debounce window.
  const persistTimerRef = useRef<number | null>(null);
  useEffect(() => {
    const snapshot = snapshotConversationSession(conversationSession, Date.now(), unsentTitle);
    if (!snapshot) return;
    if (persistTimerRef.current !== null) window.clearTimeout(persistTimerRef.current);
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null;
      setConversations(persistConversation(snapshot));
    }, 1_000);
    return () => {
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
      }
    };
  }, [conversationSession, unsentTitle]);

  // Flush whatever the latest commit was on unmount so a view switch
  // mid-stream doesn't drop the in-flight conversation. `msgsRef` is
  // already kept in sync above, and the persist effect above will
  // have run for the most recent state when React re-rendered.
  useEffect(() => () => {
    const session = conversationSessionRef.current;
    const draft = readComposerDraft(composerDraftKey(session.workspaceRoot, session.conversationId));
    const snapshot = snapshotConversationSession(session, Date.now(), draft.text || draft.attachments[0]?.path);
    if (snapshot) persistConversation(snapshot);
    // Everything mutable reads through the Conversation Session ref: this []
    // cleanup otherwise sees first-render values after a history or Provider
    // switch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!historyOpen) return;
    function onDown(e: MouseEvent) { if (historyRef.current && !historyRef.current.contains(e.target as Node)) setHistoryOpen(false); }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [historyOpen]);

  // Persist the per-provider model memory — but never on mount: at mount the
  // provider was restored from this panel's own storage while `model` is
  // App's last value for the panel, and after a relaunch those can belong to
  // DIFFERENT providers (an Ollama tag under `klide.model.claude-code` is how
  // a delegate once spawned with `--model pierreprudh/lfm2.5…`). Only picks
  // made after mount — always provider-consistent — are worth remembering.
  const modelPersistArmed = useRef(false);
  const lastPersistedModelRef = useRef(model);
  useEffect(() => {
    if (!modelPersistArmed.current) {
      modelPersistArmed.current = true;
      return;
    }
    // A Provider switch re-runs this effect while `model` still holds the old
    // Provider's pick for a render — writing then files Auto's `auto` under
    // `klide.model.opencode`, and OpenCode refused every later launch. Only a
    // changed model is a pick; a model that plainly isn't this Provider's
    // never is.
    const modelChanged = lastPersistedModelRef.current !== model;
    lastPersistedModelRef.current = model;
    if (!modelChanged || isForeignModelFor(provider, model)) return;
    // A model the *Provider* chose (the current pick was retired from its
    // list) reaches this effect indistinguishably from one a human picked, and
    // writing it makes the substitute the remembered default forever. That is
    // how one stale pick became a permanent one: the panel landed on the
    // oldest star for the Provider, wrote it here, and every later mount read
    // it back. Retirements announce themselves through this ref and are not
    // remembered; the pick they replace stays the last human answer.
    if (autoPickedModelRef.current === model) {
      autoPickedModelRef.current = null;
      return;
    }
    localStorage.setItem(`klide.model.${provider}`, model);
  }, [model, provider]);

  useEffect(() => {
    let cancelled = false;
    async function loadProviderModels() {
      try {
        const names = await listProviderModels(provider);
        if (cancelled) return;
        if (!isLocalProvider) setConnected(true);
        const fallbackModel = defaultModelForProvider(provider);
        const next = names.length > 0 ? [...names] : fallbackModel ? [fallbackModel] : [];
        // Built-in delegate CLIs always offer "default" first: spawn with no
        // model flag, so the CLI opens on its own configured default model.
        if (isDelegateId(provider) && !next.includes(CLI_DEFAULT_MODEL)) {
          next.unshift(CLI_DEFAULT_MODEL);
        }
        // Delegate caches/defaults are partial, not a declaration that a
        // saved model was retired. Let the CLI validate its own model id.
        if (isDelegateId(provider) && model && !next.includes(model)) next.push(model);
        onAvailableModelsChange(next);
        // The Provider does not serve the current pick, so it has to move —
        // but to the best-evidenced model, not to whichever star is oldest
        // (`unavailableModelFallback` records what that cost).
        const retired = unavailableModelFallback({
          available: next,
          sessionModel: model,
          rememberedModel: storedModelForProvider(provider),
          providerDefault: fallbackModel,
          favourites: favModelsFor(provider),
        });
        if (retired) retireModel(retired);
        else if (provider === "ollama" && next.length === 0 && model) retireModel("");
        if (forgetsRememberedModel({ listed: names, remembered: rememberedModelForProvider(provider), delegate: isDelegateId(provider) })) {
          forgetModelForProvider(provider);
        }
      } catch {
        if (cancelled) return;
        setConnected(false);
        // A list that failed to load has said nothing about which models this
        // Provider has, so it cannot retire the one the panel is on. Falling
        // back to the remembered model here used to turn a network blip into a
        // model pick — and the remembered value can belong to another Provider
        // (an Ollama tag under a self-hosted endpoint), which is how a Qwen
        // conversation ended up saved as an LFM one.
        if (provider === "ollama") {
          onAvailableModelsChange([]);
          return;
        }
        const fallback = offlineModelFallback(model, storedModelForProvider(provider));
        onAvailableModelsChange([fallback]);
        if (model !== fallback) retireModel(fallback);
      }
    }
    void loadProviderModels();
    return () => { cancelled = true; };
  }, [provider, apiKeyVersion, serverRefresh, model]);

  useEffect(() => {
    if (!isLocalProvider) {
      setServerRunning(false);
      return;
    }
    // Quick while the server is down (it may be starting), slow once it is
    // up: a send to a server that died since says so on its own.
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      let running = false;
      try {
        running = await readLocalProviderStatus(provider);
        if (!alive) return;
        setServerRunning(running);
        setConnected(running);
        if (running) setServerError(null);
      } catch {
        if (!alive) return;
        setServerRunning(false);
        setConnected(false);
      }
      timer = setTimeout(() => void check(), running ? 20_000 : 4_000);
    }
    void check();
    return () => { alive = false; clearTimeout(timer); };
  }, [provider]);

  function applyModelInspection(inspection: ModelInspection) {
    setModelSupportsTools(inspection.supportsTools);
    setModelSupportsReflection(inspection.supportsReflection);
    setModelReflectionLevels(inspection.reflectionLevels);
    setModelDefaultReasoningLevel(inspection.defaultReasoningLevel);
    setModelSupportsVision(inspection.supportsVision);
    setContextLimit(inspection.contextLimit);
    setMaxOutputTokens(inspection.maxOutputTokens ?? null);
    // Keep staged photos through model changes and metadata loading. Rust
    // resolves their vision/fallback gate when the turn is actually sent.
  }

  async function activateModelInspectionForSend(): Promise<ModelInspection> {
    if (!modelActivationDeferred || !isLocalProvider) {
      return {
        supportsTools: modelSupportsTools,
        reflectionLevels: modelReflectionLevels,
        supportsReflection: modelSupportsReflection,
        supportsVision: modelSupportsVision,
        contextLimit,
      };
    }
    const inspection = await inspectModelForRun(provider, model);
    // Clearing the gate re-arms the ordinary effect below. Mark this exact
    // pair so it does not immediately repeat the same probes we just awaited.
    manuallyInspectedModelRef.current = `${provider}\u0000${model}`;
    applyModelInspection(inspection);
    setModelActivationDeferred(false);
    return inspection;
  }

  useEffect(() => {
    const allowActivationProbe = mayActivateModel({
      deferred: modelActivationDeferred,
      managedLocal: isLocalProvider,
    });
    const inspectionKey = `${provider}\u0000${model}`;
    if (manuallyInspectedModelRef.current === inspectionKey) {
      manuallyInspectedModelRef.current = null;
      return;
    }
    let cancelled = false;
    void inspectModelForRun(provider, model, allowActivationProbe).then((inspection) => {
      if (!cancelled) applyModelInspection(inspection);
    });
    return () => { cancelled = true; };
  }, [provider, model, modelActivationDeferred, isLocalProvider]);

  useEffect(() => {
    if (!lightboxImage) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setLightboxImage(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightboxImage]);

  useEffect(() => {
    let cancelled = false;
    async function loadPricing() {
      try {
        const p = await readModelPricing(provider, model);
        if (!cancelled) setPricing(p ?? null);
      } catch { if (!cancelled) setPricing(null); }
    }
    void loadPricing();
    return () => { cancelled = true; };
  }, [provider, model]);

  // ── Agent loop (harness-only) ──
  // The cards the Run is parked on come from the controller's gate table;
  // the panel only draws them and hands back answers.
  const pendingDiff = runView.gates.diff;
  // A free-form Q&A the model is asking via the `userAnswerQuestion` tool.
  // The harness is paused waiting for the answer; this card collects it
  // and calls `agent_resolve_question` to unblock.
  const pendingQuestion = runView.gates.question;
  // The typed draft belongs to one question: it starts empty for each new
  // request and is dropped with the card, whichever way the card went.
  const [questionAnswer, setQuestionAnswer] = useState("");
  const pendingQuestionRequestId = pendingQuestion?.requestId;
  useEffect(() => { setQuestionAnswer(""); }, [pendingQuestionRequestId]);

  // The Focus variant's reading column: instead of restructuring the
  // transcript/composer DOM, the horizontal padding grows to center a
  // ~760px column — one computed gutter, no wrapper churn. The column sits
  // centred in the canvas — or, with the island column up, centred in what is
  // left of the canvas beside it, the islands' width plus their two 18px
  // margins moved to the right gutter. A question island holds that column
  // open on its own, so the conversation makes room for it the same way it
  // does for the plan.
  // The whole column, hidden. Two windows that each close one card still left
  // the corner standing, and there was no way back to the plain canvas — so
  // the column itself takes a switch. A parked question overrides it: that
  // card holds the run, and hiding the run's own question would strand it.
  const [sidePanelHidden, setSidePanelHidden] = useState(false);
  useEffect(() => {
    if (missionPresent) setSidePanelHidden(false);
  }, [currentId, missionPresent]);

  // The result is not dismissible: what a run produced stays in the corner for
  // as long as the run is the latest one. The column's close folds it to its
  // mark like everything else, and the next run replaces it — but there is no
  // way to lose the files a run made while looking at that run.

  // The newest turn whose evidence is worth opening — what "the result" means
  // on the canvas, where there is room for one entry, not one per turn.
  const referenceCallback = useRef(onDocumentReferences);
  referenceCallback.current = onDocumentReferences;
  const [recoveredDocuments, setRecoveredDocuments] = useState<{runId: string; references: {path: string; bytes: number}[]} | null>(null);
  const recoveryCompletion = [...msgs].reverse().flatMap(message => message.role === "system" && message.completion ? [message.completion] : [])[0];
  // The conversation owns the transcript even when a cached completion is
  // absent or belongs to an older attempt.
  const recoveryRunId = currentId;
  const recoveryCompletedAt = recoveryCompletion?.completedAt;
  useEffect(() => {
    if (!recoveryRunId || delegateSession || streaming || msgs.length === 0) return;
    let live = true;
    void invoke<{path: string; workspaceRoot: string; bytes: number}[]>("agent_run_document_references", {runId: recoveryRunId}).then(references => {
      if (!live) return;
      referenceCallback.current?.(references);
      // Transcript replay owns messages and may replace them after this read.
      // Keep recovered documents separately so replay cannot erase the corner.
      setRecoveredDocuments({runId: recoveryRunId, references});
    }).catch(error => {
      if (live) notify(`Could not restore document previews: ${String(error)}`, { tone: "error" });
    });
    return () => { live = false; };
  }, [recoveryRunId, recoveryCompletedAt, delegateSession, streaming, msgs.length]);

  const latestCompletion = useMemo(
    () => latestReviewCompletion(msgs, recoveredDocuments, currentId),
    [msgs, recoveredDocuments, currentId],
  );
  // Revert lives on the result card, and only on the latest one: it undoes
  // the conversation's checkpoints, which an older card would overreach.
  function completionRevert(completion: RunCompletion) {
    // Availability is the checkpoints on disk (the card reads them), not this
    // mount's memory of what it saw written — that is gone after a restart.
    if (streaming || !latestCompletion) return undefined;
    if (completion.runId !== latestCompletion.runId || completion.completedAt !== latestCompletion.completedAt) return undefined;
    return { busy: reverting, onRevert: () => void revertThisRun(completion.files) };
  }

  // The canvas' own width, measured: the island column's size is a share of it,
  // not a constant. `width` (the prop) is the panel's assigned width and means
  // nothing in Focus, where the panel fills its host.
  const canvasRef = useRef<HTMLDivElement>(null);
  const [canvasWidth, setCanvasWidth] = useState(0);
  useEffect(() => {
    const el = canvasRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const report = () => setCanvasWidth(Math.round(el.getBoundingClientRect().width));
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // One rule for the corner: the islands take what is left once the prose has
  // a readable 560px, clamped to the column's own range. So a smaller window
  // shrinks the plan, the result and the question together instead of pushing
  // the conversation into a gutter — and under 260px the result entry drops
  // its words for its mark, since a column that narrow is a corner, not a
  // panel. Width 0 is "not measured yet"; assume the roomy case.


  // Anything in the column holds it open — a result entry on its own counted
  // for nothing here, so the conversation kept the full canvas and the pill
  // floated over the prose in the corner.
  // The corner's geometry is one rule, tested on its own (canvasColumn.ts):
  // what each slot is showing decides the column's width, whether the canvas
  // gives up a panel's width or a mark's lane, and whether there is anything
  // for the close control to close.
  // What the latest answer drew. The drawing is in the chat, as a figure; on
  // a roomy Focus canvas the column shows it again beside the prose, where a
  // reader can keep it in view while the conversation scrolls. The column
  // shows the newest answer that drew anything, and nothing on a canvas too
  // narrow for a full-width column — there the chat's figure is the one copy.
  // A fence still streaming is not a visual yet — `visualBlocksOf` counts
  // closed ones.
  const latestVisuals = useMemo(() => {
    if (variant !== "focus" || !showsVisuals(canvasWidth)) return null;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role !== "assistant" || m.delegateConsole) continue;
      const visuals = visualBlocksOf(m.content);
      if (visuals.length > 0) return { sourceKey: `${currentId}:${i}`, visuals };
    }
    return null;
  }, [variant, msgs, currentId, canvasWidth]);

  // Measure the shell, so resizing the chat pane never feeds back into the dock width.
  const [workspaceSpace, setWorkspaceSpace] = useState(0);
  const previewDock = previewWidth ?? designDockWidth(workspaceSpace);
  const [focusStyle] = useSetting(SETTINGS.focusStyle);
  useLayoutEffect(() => {
    const shell = conversationRef.current?.closest<HTMLElement>('.klide-focus-shell[data-style="workspace"]');
    if (!designOpen || variant !== "focus" || !shell) { setWorkspaceSpace(0); return; }
    const measure = () => setWorkspaceSpace(shell.clientWidth - 8);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(shell);
    return () => observer.disconnect();
  }, [designOpen, variant, focusStyle]);
  useLayoutEffect(() => {
    const shell = conversationRef.current?.closest<HTMLElement>(".klide-focus-shell");
    if (!shell || !workspaceSpace || !designOpen) return;
    shell.style.setProperty("--preview-gutter", `${previewDock + 8}px`);
    return () => { shell.style.removeProperty("--preview-gutter"); };
  }, [workspaceSpace, previewDock, designOpen]);
  // The card makes room as the preview comes, and takes it back as it leaves.
  const besidePreview = designOpen && workspaceSpace > 0;
  useLayoutEffect(() => {
    if (!besidePreview) return;
    glidePreview();
    return () => glidePreview();
  }, [besidePreview]);
  // The preview stands where the column does. With no room for both, the column
  // waits as its marks, and comes back once the card has its width again. In a
  // split, the other conversation's column makes room as well.
  const crowded = previewOnScreen && (!fitsColumn(canvasWidth) || (workspaceSpace > 0 && !fitsColumn(workspaceSpace - previewDock - 8)));
  const [columnYields, setColumnYields] = useState(false);
  useLayoutEffect(() => {
    if (crowded) { setColumnYields(true); return; }
    // There is one card, also in a split: both halves are inside it. Whole, it
    // fills the shell but for its 8px gutter, however narrow each half is.
    const card = conversationRef.current?.closest(".klide-focus-main");
    const whole = !card?.parentElement || card.clientWidth > card.parentElement.clientWidth - 18;
    if (previewOnScreen || whole || fitsColumn(canvasWidth)) setColumnYields(false);
  }, [crowded, previewOnScreen, canvasWidth]);
  const openSidePanel = () => {
    setSidePanelHidden(false);
    if (crowded) hidePreview(); else setColumnYields(false);
  };

  // A race is several of these side by side, and a side question sits in the
  // conversation that has the mark.
  const canPreview = variant === "focus" && !!workspaceRoot && !remoteMachine && !onSendToRace && !sideQuestion;
  const appRunning = useAppRunning(workspaceRoot, canPreview && !designOpen && (!!fill || visible), previewed, streaming);
  const previewMark = canPreview && appRunning && !designOpen;
  const column = columnGeometry({
    planSlot,
    resultUp: latestCompletion !== undefined,
    visualUp: latestVisuals !== null,
    observerUp: githubPresence.runId === currentId && githubPresence.present,
    missionUp: missionPresent,
    previewMark,
    hidden: sidePanelHidden || columnYields,
    canvasWidth,
  });

  // The preview takes the right of the canvas; the conversation re-centres in what is left.
  const focusInset = variant === "focus" ? (designOpen && !workspaceSpace ? Math.max(column.inset, (previewWidth ?? designDockWidth(window.innerWidth)) + 16) : column.inset) : 0;
  const focusGutterLeft = `calc(max(20px, (100% - ${760 + focusInset}px) / 2))`;
  const focusGutterRight = `calc(max(20px, (100% - ${760 + focusInset}px) / 2) + ${focusInset}px)`;
  // What a *page* may take back from those gutters. A diagram sits in the
  // reading column like a paragraph; a document a model wrote is a surface of
  // its own and grows past the column — wide, not edge to edge: to 1040px at
  // most, never past the 20px the column always keeps, never over the island
  // column. Handed down as a variable so the figure in `markdown.tsx` can
  // pull itself out without knowing where it is rendered
  // (`.inline-visual-page` in tokens.css); in the workbench panel it is 0 and
  // the page spans the panel.
  const readingBleed = variant === "focus" && canvasWidth > 0
    ? Math.max(0, Math.min((1040 - 760) / 2, (canvasWidth - 760 - focusInset) / 2 - 20))
    : 0;
  // In Focus the transcript scrolls under the composer, so its last lines
  // dissolve over the final 40px instead of being cut flat at the composer's
  // top edge; the bottom padding grows by the same amount so a transcript
  // scrolled to its end still shows its last line in full above the fade.
  const focusFade = variant === "focus" ? 40 : 0;
  // Permission gate: the harness pauses and emits a request — a shell command,
  // a network target, or a message to another agent — and the user approves or
  // rejects (approveCommand / rejectCommand) before it runs. The card renders
  // from `pendingPermission` — the controller's raw request, drawn through
  // `permissionCard` so a recovered request and a live one look the same.
  const pendingPermissionGate = runView.gates.permission;
  const pendingPermission = useMemo(
    () => pendingPermissionGate ? permissionCard(pendingPermissionGate.runId, pendingPermissionGate.request, peerIndex) : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pendingPermissionGate, peerIndex],
  );

  /**
   * Everything the harness needs to start one turn — the system prompt, the
   * harness settings, the Goal policy as it stands *now*. Called by the run
   * controller at dispatch, so a turn that waited behind a busy Run carries
   * the rung as it is when its Run actually starts, not as it was when the
   * message was typed. Identity (run id, parent) is the controller's.
   */
  function buildTurnRequest(turn: QueuedTurn): Omit<StartAgentRunInput, "runId" | "parentId"> {
    const { carriedHistory: carry, rewind } = conversationSessionRef.current;
    const carriedTurn = carry != null
      ? withCarriedHistory(historyBefore(msgsRef.current, turn.text), turn.text, carry, turn.attachments)
      : { text: turn.text, attachments: turn.attachments, conversationHistory: undefined };
    // The same prompt as the draft estimate, plus the turn's own role.
    const systemPrompt = systemPromptFor(promptContext, {
      mode: turn.mode, provider: turn.provider, model: turn.model,
      toolsAvailable: turn.modelSupportsTools,
      subagent: turn.subagent ? resolveSubagent(turn.subagent) : undefined,
    });
    const reflectionLevel = turn.modelSupportsReflection ? turn.reflectionLevel : undefined;
    const parentContext = sideQuestion?.getContext() ?? (sideQuestionParent ? loadConversations<Conversation>().find(conversation => conversation.id === sideQuestionParent)?.msgs : undefined);
    const attachments = parentContext ? [...carriedTurn.attachments, { path: PARENT_SNAPSHOT, content: sideQuestionContext(parentContext, sideQuestionParent) }] : carriedTurn.attachments;
    return {
      sideQuestionOf: sideQuestionParent,
      workspaceRoot, mode: sideQuestionParent ? "plan" : turn.mode, provider: turn.provider, model: turn.model,
      text: carriedTurn.text, attachments,
      messageId: turn.clientId,
      // A subagent's turn has a Transcript of its own: nothing to end there.
      rewind: turn.subagent ? undefined : rewind ?? undefined,
      retry: turn.retry,
      // Everything imported was removed: an empty record replaces the stored one.
      conversationHistory: carriedTurn.conversationHistory ?? (carry != null && rewind?.length ? { source: carry, messages: [] } : undefined),
      context: { workspaceRoot, attachments, lensItems: turn.projectContext?.items ?? [], estimatedTokens: 0, omitted: [] },
      systemPrompt,
      skills: enabledRunSkills(skills),
      ...runSettings(harnessSettings, {
        mode: turn.mode, provider: turn.provider, model: turn.model,
        detectedWindow: contextLimit ?? 0, isGoal: !!turn.goal,
      }),
      reflectionLevel,
      requireDiffReview,
      autoApproveCommands: launch.autoApproveCommands || undefined,
      nativePermissionMode: launch.nativePermissionMode,
      goal: turn.goal,
      // A thread carried in from a CLI's own session continues *that* session
      // on its first headless turn; the Rust side ignores it once the CLI has
      // reported a newer id of its own.
      delegateSession: conversationSessionRef.current.delegateSession ?? undefined,
      // A name for a new thread, asked beside its first turn
      // (`conversationNaming.ts` says when; Rust `agent::naming` says who).
      naming: namingRequestFor({
        settings: harnessSettings,
        messages: msgsRef.current,
        renamed: loadConversations<Conversation>().find((c) => c.id === conversationSessionRef.current.conversationId)?.renamed === true,
        subagent: !!turn.subagent,
      }),
    };
  }

  async function ensureLocalServerReady(): Promise<boolean> {
    if (!isLocalProvider) return true;
    setServerError(null);
    try {
      const running = await readLocalProviderStatus(provider);
      // For MLX, "port is up" isn't enough — the model may still be cold. Only
      // take the fast path once we've warmed this exact model; otherwise fall
      // through to start, which warms it (and shows the starting animation).
      if (running && (provider !== "mlx" || mlxWarmedRef.current === model)) {
        setServerRunning(true);
        setConnected(true);
        return true;
      }
    } catch {
      // Try to start it below.
    }

    setServerStarting(true);
    try {
      const started = await startLocalProvider({
        provider,
        model,
        concurrency: harnessSettings?.serverConcurrency,
      });
      setServerRunning(started);
      setConnected(started);
      if (!started) {
        setServerError(`${providerName(provider)} did not start.`);
        return false;
      }
      // ai_local_server_start blocks on an MLX warm-up before returning true.
      if (provider === "mlx") mlxWarmedRef.current = model;
      return true;
    } catch (e) {
      const message = String(e);
      setServerRunning(false);
      setConnected(false);
      setServerError(message);
      return false;
    } finally {
      setServerStarting(false);
    }
  }

  // Per-message actions (Retry / Edit / Branch / Delete). All assume the
  // harness is idle — the chip row renders them disabled while `streaming`.
  // Retry and Edit replace a message and everything after it, once the new
  // turn is ready to go: a server that does not start leaves the thread as it
  // was. The composer's own draft and files are not part of it.
  const resending = useRef<string | null>(null);
  async function resend(message: Msg & { role: "user" }, text: string): Promise<boolean> {
    // ⌘↩ also blurs the edit box, which commits the same words twice. Other
    // words, sent while the server is still starting, are handed back.
    if (resending.current !== null) return resending.current === text;
    resending.current = text;
    try {
      return await send({ origin: "resend", text, message });
    } finally {
      resending.current = null;
    }
  }

  function retryFromMessage(i: number) {
    if (streaming) return;
    let at = i;
    while (at >= 0 && msgs[at]?.role !== "user") at -= 1;
    const message = msgs[at];
    if (message?.role !== "user" || (!message.content.trim() && !message.attachments?.length)) return;
    void resend(message, message.content);
  }

  function editMessage(i: number) {
    if (streaming) return;
    const m = msgs[i];
    if (m?.role !== "user") return;
    setEditingIdx(i);
    setEditingDraft(m.content);
  }

  function commitEdit(i: number) {
    const m = msgs[i];
    if (m?.role !== "user") return;
    const text = editingDraft;
    setEditingIdx(null);
    setEditingDraft("");
    if (!text.trim() || text === m.content) return;
    // The conversation id stays: this is an in-place edit-and-regenerate, not
    // a new chat. A turn that could not start gives the edited words back.
    const conversationId = conversationSessionRef.current.conversationId;
    void resend(m, text).then((left) => {
      if (left || conversationSessionRef.current.conversationId !== conversationId) return;
      setEditingIdx(i);
      setEditingDraft(text);
    });
  }

  function cancelEdit() {
    setEditingIdx(null);
    setEditingDraft("");
  }

  function branchFromMessage(i: number) {
    if (streaming) return;
    const newMsgs = msgs.slice(0, i + 1);
    if (newMsgs.length === 0) return;
    const nid = genId();
    transitionConversation({
      type: "branched",
      conversationId: nid,
      messageIndex: i,
      mode: "chat",
      createdAt: Date.now(),
    });
    setMeasuredPromptTokens(null);
    setMeasuredUsageTokens(null);
    // The msgs/currentId persist effect will write the branched chat; the
    // previous one stays in localStorage untouched.
  }

  function branchMessageInWorktree(i: number) {
    if (streaming) return;
    const newMsgs = msgs.slice(0, i + 1);
    if (newMsgs.length === 0) return;
    const nid = genId();
    const lineage: Conversation["forkedFrom"] = {
      conversationId: currentId,
      title: deriveTitle(msgsRef.current),
      messageIndex: i,
      createdAt: Date.now(),
      mode: "worktree",
    };
    onForkConversationInWorktree?.(
      {
        id: nid,
        title: `Branch: ${deriveTitle(newMsgs)}`,
        msgs: newMsgs,
        updatedAt: Date.now(),
        provider,
        model,
        cwd: workspaceRoot,
        carriedHistory: carriedInto(conversationSessionRef.current),
        forkedFrom: lineage,
      },
      workspaceRoot,
    );
  }

  function deleteMessage(i: number) {
    if (streaming) return;
    const m = msgs[i];
    if (m?.role !== "user") return;
    transitionConversation({ type: "rewound", messageIndex: i, at: Date.now() });
  }

  /** Words typed outside this composer whose turn could not start come back
   *  to it, unless something is already being written there. */
  function returnToDraft(turn: { text: string; attachments?: Attachment[]; mode?: AgentMode }) {
    setInput((current) => (current.trim() ? `${turn.text}\n\n${current}` : turn.text));
    if (turn.attachments?.length) setPendingAttachments((current) => [...turn.attachments!, ...current]);
    if (turn.mode) setNextSendMode(turn.mode);
  }
  async function sendOrReturn(source: Extract<TurnSource, { origin: "first-message" | "follow-up" }>) {
    if (!(await send(source))) returnToDraft(source);
  }

  /** Send one message, from wherever it was written. What it may take from the
   *  composer is `turnAssembly`'s call, and it is only taken once the turn is
   *  ready to go. False when no turn left: nothing was taken or replaced. */
  async function send(source: TurnSource = { origin: "composer" }): Promise<boolean> {
    const message = readSource(source, {
      draft: input,
      attachments: pendingAttachments,
      nextMode: nextSendMode,
      output: artifactOutput,
      loneSkillLede: !!skillToken && !draftBody.trim(),
    }, skills);
    const { takes } = message;
    const conversationId = conversationSessionRef.current.conversationId;
    const takeFromComposer = () => {
      if (takes.draft) {
        // Anything typed while the turn was getting ready stays.
        setInput((current) => (current === input ? "" : current));
        setMention(null); setSlash(null);
        historyIndexRef.current = null; historyDraftRef.current = "";
      }
      if (takes.staged) {
        setNextSendMode(null);
        setArtifactOutput(null);
      }
    };
    const replaceMessage = () => {
      if (source.origin !== "resend") return true;
      // Found by identity: rows may have arrived while the server started.
      const at = msgsRef.current.indexOf(source.message);
      if (at < 0) return false;
      transitionConversation({ type: "rewound", messageIndex: at, at: Date.now() });
      return true;
    };
    // Whether this is a turn is `admitDraft`'s call, shared with Focus: `/btw`
    // goes to the side; a busy composer (server warming, or the terminal
    // mid-turn — a headless turn now would drive it from two sides), an empty
    // draft, a lone skill lede, a bare `/goal` or `/mission`, or a text-less
    // turn for a delegate TUI is not a turn.
    const admission = admitMessage(message, {
      isSideQuestion: !!sideQuestionParent,
      busy: terminalTurn === "running" || serverStarting,
      missingModel: provider === "ollama" && !model,
      textOnly: !!delegateSession,
    });
    if (admission.kind === "side-question") {
      openSideQuestion(admission.question);
      if (takes.draft) { setInput(""); setSlash(null); }
      return true;
    }
    if (admission.kind === "reject") return false;
    if (delegateSession) {
      // Delegate TUIs take text only — attachments aren't wired to their stdin.
      if (terminalSendPending.current) return false;
      terminalSendPending.current = true;
      try {
        await writeDelegatePty(delegateSessionId(currentId, provider), `${message.text}\r`);
        if (conversationSessionRef.current.conversationId === currentId) {
          takeFromComposer();
          replaceMessage();
        }
        return true;
      } catch (error) {
        notify(`Couldn't send the message: ${errMessage(error)}`, { tone: "error" });
        return false;
      } finally { terminalSendPending.current = false; }
    }
    cancelledWarmupRef.current = false;
    if (!(await ensureLocalServerReady())) return false;
    // User hit Stop while the server was warming up — back out before launching.
    if (cancelledWarmupRef.current) { cancelledWarmupRef.current = false; return false; }
    // This is the activation boundary for a resumed local conversation. The
    // transcript itself stays passive; only a genuine send may inspect/warm
    // its saved model. Await the result so this first turn gets the correct
    // tool/reflection flags instead of the previous conversation's values.
    const inspection = await activateModelInspectionForSend();
    if (source.origin === "resend" && conversationSessionRef.current.conversationId !== conversationId) return false;
    // A conversation that no longer fits is not this panel's to fold: the
    // Run trims and, if it must, summarizes its own older turns before its
    // first request (agent/compaction.rs), the same for every surface.
    takeFromComposer();
    if (takes.staged) setPendingAttachments((current) => current.filter((a) => !message.attachments.includes(a)));
    if (!replaceMessage()) return false;
    const { turn, background, tookEditor } = await assembleTurn(message, admission, {
      clientId: genId(),
      isSideQuestion: !!sideQuestionParent,
      pickedMode: agentModeRef.current,
      provider, model,
      modelSupportsTools: inspection.supportsTools,
      modelSupportsReflection: inspection.supportsReflection,
      reflectionLevel: reflectionLevelWithin(panelReflectionLevel, inspection.reflectionLevels),
      delegatesWork: providerDelegatesWork,
      mentionedFiles: collectAttachments,
      editorFiles: (staged) => editorAttachments(workspaceRoot, {
        staged,
        sent: msgsRef.current.flatMap((m) => (m.role === "user" ? m.attachments ?? [] : [])),
        canReadFiles: inspection.supportsTools || providerDelegatesWork,
      }),
      projectContext: (text) => {
        const items = lensItemsForPrompt(projectContext, text, contextMode);
        return items.length > 0 ? { mode: contextMode, items } : undefined;
      },
    });
    if (tookEditor) spendSelection();
    if (message.missingFiles.length) {
      notify(`Sent without ${message.missingFiles.join(", ")}: no longer stored. Attach it again if it matters.`, { tone: "warn" });
    }
    controller.send(turn);
    for (const call of background) void runBackgroundSubagent(call.subagent, call.task);
    return true;
  }

  // Run a named subagent in the background alongside the main conversation: drop
  // a pending report bubble, run a child run (parentId = conversation, so
  // Mission Control nests it), and fill the bubble in when it finishes. Updates
  // are keyed by runId — never by index — so they never collide with the main
  // turn's streaming. Read-only roles report; edits auto-apply (checkpointed),
  // since a background run has no diff-review surface.
  async function runBackgroundSubagent(def: Subagent, task: string) {
    const runId = `${currentId}-bg-${genId()}`;
    const placeholder: Msg = { role: "assistant", content: "", subagent: def.label, subagentRunId: runId, subagentPending: true };
    msgsRef.current = [...msgsRef.current, placeholder];
    setMsgs(msgsRef.current);
    const childModel = def.model ?? model;
    const systemPrompt = systemPromptFor(promptContext, {
      mode: def.mode, provider, model: childModel, subagent: def, background: true,
      toolsAvailable: modelSupportsTools && def.mode !== "chat",
    });
    let report = "";
    try {
      const session = await startAgentRun({
        runId, parentId: currentId, workspaceRoot, mode: def.mode,
        provider, model: childModel, text: task, attachments: [],
        context: { workspaceRoot, attachments: [], lensItems: [], estimatedTokens: 0, omitted: [] },
        systemPrompt,
        skills: enabledRunSkills(skills),
        requireDiffReview: false,
        ...runSettings(harnessSettings, {
          mode: def.mode, provider, model: childModel,
          detectedWindow: childModel === model ? contextLimit ?? 0 : 0,
        }),
      }, (ev) => {
        if (ev.type === "assistant_message") {
          const t = extractAssistantText(ev.content);
          if (t.trim()) report = t;
        } else if (ev.type === "run_error") {
          report = `Subagent error: ${ev.error.message}`;
        }
      });
      await session.done;
    } catch (e) {
      report = `Subagent run failed: ${(e as Error).message}`;
    }
    const next = msgsRef.current.map((m) =>
      m.role === "assistant" && m.subagentRunId === runId
        ? { ...m, content: report.trim() || "(subagent produced no output)", subagentPending: false }
        : m
    );
    msgsRef.current = next;
    setMsgs(next);
  }

  // Every card answer goes through `controller.resolve`, which reads the card
  // on screen at that moment and reports a refusal through `onGateFailed`
  // (below) — the one snapshot → clear → resolve → notify shape, once.
  async function handleDiffApply() {
    if (!pendingDiff || acceptingChanges) return;
    setAcceptingChanges(true);
    try {
      await controller.resolve({ gate: "diff", decision: { behavior: "apply" } });
    } finally {
      setAcceptingChanges(false);
    }
  }

  // "Validate all" — apply this edit AND stop asking: scope "run" covers the
  // rest of the live run in the harness, and flipping the rung to auto-accept
  // covers every later turn (plus lights the right rung in the + menu).
  async function handleDiffApplyAll() {
    if (!pendingDiff || acceptingChanges) return;
    setAcceptingChanges(true);
    try {
      if (await controller.resolve({ gate: "diff", decision: { behavior: "apply", scope: "run" } })) {
        onRequireDiffReviewChange?.(false);
      }
    } finally {
      setAcceptingChanges(false);
    }
  }

  async function handleDiffReject() {
    await controller.resolve({ gate: "diff", decision: { behavior: "reject" } });
  }

  // "Request changes" — reject with the user's review note attached, so the
  // model revises the edit toward the feedback instead of abandoning course.
  async function handleDiffRequestChanges(note: string) {
    await controller.resolve({ gate: "diff", decision: { behavior: "reject", note } });
  }

  // Q&A submit: send the typed answer to the harness. The Rust side replaces
  // the literal "(skipped)" with a friendlier marker before returning it
  // to the model — we send the sentinel ourselves for Skip.
  // `picked` is a clicked choice: it answers at once, without touching the
  // typed draft.
  async function submitQuestion(picked?: string) {
    await controller.resolve({ gate: "question", answer: picked ?? questionAnswer });
  }

  function skipQuestion() {
    void controller.resolve({ gate: "question", answer: "(skipped)" });
  }

  // Letting a peer's message in should not leave it waiting for the user to
  // find something else to say: start a turn with no words of the user's own,
  // so the Run reads it now. Only when the conversation is idle — a live turn
  // reaches the boundary on its own. The wake keeps the thread's own Mode:
  // Chat reads its inbox too, and a peer's message never earns more tools.
  async function wakeForInbox() {
    const state = controller.getState();
    if (streaming || state.queued > 0 || state.following) return;
    const mode = wakeTurnMode(agentModeRef.current);
    const modelInspection = await activateModelInspectionForSend();
    controller.send({
      clientId: genId(),
      text: "",
      wake: true,
      mode,
      provider,
      model,
      modelSupportsTools: modelInspection.supportsTools,
      modelSupportsReflection: modelInspection.supportsReflection,
      reflectionLevel: reflectionLevelWithin(panelReflectionLevel, modelInspection.reflectionLevels),
      attachments: [],
    });
  }

  // Try again on a retryable failure: the Run continues from its transcript
  // with no new words — tool calls that already ran are replayed as history,
  // not run again. Explicit retry intent distinguishes this from an inbox
  // wake. Same Mode, same rung as a send now.
  async function continueAfterFailure() {
    const state = controller.getState();
    if (streaming || state.queued > 0 || state.following) return;
    const modelInspection = await activateModelInspectionForSend();
    controller.send({
      clientId: genId(),
      text: "",
      wake: true,
      retry: true,
      mode: agentModeRef.current,
      provider,
      model,
      modelSupportsTools: modelInspection.supportsTools,
      modelSupportsReflection: modelInspection.supportsReflection,
      reflectionLevel: reflectionLevelWithin(panelReflectionLevel, modelInspection.reflectionLevels),
      attachments: [],
    });
  }

  function approveCommand(scope: "once" | "run" | "project" = "once", pattern?: string) {
    void controller.resolve({
      gate: "permission",
      decision: pattern ? { behavior: "allow", scope, pattern } : { behavior: "allow", scope },
    });
  }

  function rejectCommand() {
    void controller.resolve({ gate: "permission", decision: { behavior: "deny" } });
  }

  /** The dispatch card's "Full auto": approve the dispatch and start the
   *  worker on the full-auto rung, whatever this conversation's own is. */
  function dispatchFullAuto() {
    void controller.resolve({ gate: "permission", decision: { behavior: "allow", scope: "once", workerFullAuto: true } });
  }

  /** What a refused card answer says, by what was being answered. */
  function gateFailureLabel(decision: GateDecision): string {
    switch (decision.gate) {
      case "diff":
        return decision.decision.behavior === "apply" ? "Couldn't accept the modification" : "Couldn't reject the modification";
      case "permission":
        return decision.decision.behavior === "allow" ? "Couldn't approve the command" : "Couldn't reject the command";
      case "question":
        return decision.answer === "(skipped)" ? "Couldn't skip the question" : "Couldn't send your answer";
    }
  }

  // The controller's dependencies, as of this render. Assigned every render
  // (see where the controller is created) so an async drain, a resolve or a
  // follower always acts on current props and state, never on the closure of
  // the render that started it.
  controllerDepsRef.current = {
    client: runClient,
    transcript: {
      read: () => msgsRef.current,
      // `setMsgs` advances `msgsRef` synchronously through the one transition
      // function, ahead of the React commit — the run callbacks are async and
      // need the latest array before React has rendered it.
      commit: setMsgs,
    },
    conversationId: () => conversationSessionRef.current.conversationId,
    session: { runStarted: startConversationRun, originResolved: resolveConversationOrigin, turnAccepted: recordAcceptedTurn, runSettled: settleConversationRun },
    removed: () => conversationSessionRef.current.rewind ?? undefined,
    delegateStyle: variant === "focus" ? "headless" : "console",
    pricing,
    request: buildTurnRequest,
    // `providerFailureMessage` drops the `(e as Error)` cast: a rejected Tauri
    // command throws a bare string, which rendered as "undefined".
    failureText: (error, turn) => providerFailureMessage(error, providerName(turn.provider)),
    hooks: {
      // Sending, and a fresh assistant turn, are the two places we yank the
      // user back to the bottom even if they were scrolled up reading
      // context: the action implies "I want to see the reply".
      onTurnQueued: () => { forceStickToBottom(); playSound("send"); },
      onTurnStarted: forceStickToBottom,
      onMeasuredPromptTokens: setMeasuredPromptTokens,
      onMeasuredUsage: setMeasuredUsageTokens,
      onMeasuredContextWindow: setReportedContextWindow,
      // A top-level Run's id is its conversation's; a subagent's never matches
      // a stored thread and falls through.
      onTitled: suggestConversationTitle,
      onOpenCliSession: (session) => onOpenCliSession?.(session),
      onOpenPreview: (url) => {
        if (!remoteMachine && workspaceRoot) openDesign(true, { url, fromAgent: true });
      },
      onInspectPreview: (request) => {
        if (!remoteMachine && !sideQuestionParent && request.workspaceRoot === workspaceRoot) void inspectPreview(currentId, request);
      },
      onFileChanged: (path) => {
        runChangedPathsRef.current.add(path);
        setRevertableFiles(runChangedPathsRef.current.size);
        onFileWritten?.(path);
        // Refresh git status (sidebar decorations, project graph) so the
        // edit shows up in the workbench the moment the harness writes it —
        // the watcher would catch it eventually but with a 250ms delay and
        // only on file events, not for create/delete-then-recreate.
        onWorkspaceChanged?.();
        const skillName = skillFolderOf(path);
        if (skillName) onSkillGenerated?.({ relPath: path, name: skillName });
      },
      // The executor (this run's model) called `consult_advisor` and is parked
      // on the shared question oneshot. Put its question to a STRONGER advisor
      // model as a one-shot chat run (no tools), nested by parentId, and
      // resolve the parent with the advice — that text becomes the tool
      // result. AI-panel runs use the global advisor setting.
      onAdvisorRequested: (event) => {
        void serviceAdvisorConsult({ event, advisor: resolveAdvisor(harnessSettings), workspaceRoot });
      },
      // A failed MLX stream may mean the model went cold — re-warm next send.
      onTurnFailed: (turn) => {
        if (turn.provider === "mlx") mlxWarmedRef.current = null;
      },
      onTurnUnsent: (turn, conversationId, text) => {
        const stored = loadConversations<Conversation>().find((c) => c.id === conversationId);
        const msgs = stored && settleUnsentTurn(stored.msgs, turn.clientId, text);
        if (stored && msgs) setConversations(persistConversation({ ...stored, msgs, updatedAt: Date.now() }));
        notify(`Message not delivered${stored ? ` in “${stored.title}”` : ""}: ${text}`, { tone: "error" });
      },
      onTurnSettled: (turn, outcome) => {
        if (!sideQuestionParent && !isOnScreen(conversationSessionRef.current.conversationId)) {
          if (outcome === "done") playSound("complete");
          else if (outcome === "failed") playSound("failure");
        }
        if (isDelegateProvider(turn.provider)) onWorkspaceChanged?.();
        // Auto-summarize on a clean `run_result` (no harness error, not user-
        // cancelled, not a turn the panel stopped watching, harness feature
        // flag on). Delegate providers have their own session memory on disk.
        if (!sideQuestionParent && outcome === "done" && harnessSettings?.autoMemoryOnRunDone !== false && !isDelegateProvider(turn.provider)) {
          void runAutoSummarize(turn);
        }
      },
      onGateFailed: (decision, error) => {
        console.error(`${gateFailureLabel(decision)}:`, error);
        notify(`${gateFailureLabel(decision)}: ${errMessage(error)}`, { tone: "error" });
      },
    },
  };

  // ── RENDER ──

  const sidePanelOpen = btw?.parentId === currentId && btw.open;
  const sidePanelId = `btw-pane-${currentId}`;
  const sidePanelWorking = btwActivity?.parentId === currentId && btwActivity.active;
  const sidePanelHasHistory = (btwActivity?.parentId === currentId && btwActivity.hasContent) || conversations.some(conversation => conversation.sideQuestionOf === currentId && conversation.msgs.length > 0);
  const sideQuestionDraft = !sideQuestionParent && sideQuestionDirective(input) !== null;
  const canSend = sideQuestionDraft || ((!!(skillToken ? draftBody.trim() : input.trim()) || (canAttachFiles && pendingAttachments.length > 0)) && (provider !== "ollama" || !!model) && !serverStarting && !compacting && terminalTurn !== "running");
  // Hover-revealed "Send to both" over the send button (race panels only).
  const [raceSendHover, setRaceSendHover] = useState(false);
  const acceptanceMode = modificationAcceptanceMode(
    pendingDiff !== null,
    revertableFiles,
    streaming,
  );
  // One provider selector, placed in the panel header normally and in the
  // composer footer for Focus mode. Keeping a single JSX value ensures the
  // menu state, trigger ref, and provider mutation path never drift.
  const providerControl = (
    <div style={{ position: "relative", minWidth: 0 }}>
      {loginFor ? (
        <DelegateLoginModal
          providerId={loginFor as ProviderId}
          title={providerName(loginFor as ProviderId)}
          workspaceRoot={workspaceRoot}
          onClose={() => setLoginFor(null)}
          onExited={providerMenuState.refreshClis}
        />
      ) : null}
      {installFor ? (
        <DelegateLoginModal
          providerId={installFor as ProviderId}
          title={providerName(installFor as ProviderId)}
          workspaceRoot={workspaceRoot}
          install
          onClose={() => setInstallFor(null)}
          onExited={() => {
            const id = installFor;
            providerMenuState.refreshClis();
            // Installed now → pick it; a cancelled or failed install changes nothing.
            void readSubscriptionStatus(id).then((status) => { if (status.installed) selectProvider(id as ProviderId); }).catch(() => {});
          }}
        />
      ) : null}
      <button ref={providerTriggerRef} onClick={() => (providerOpen ? closeProviderMenu() : openProviderMenu())}
        title={isLocalProvider ? (connected ? `${providerName(provider)}, connected` : `${providerName(provider)}, not reachable`) : isDelegateProvider(provider) ? (connected ? `${providerName(provider)}, CLI available` : `${providerName(provider)}, check CLI install/auth`) : (connected ? `${providerName(provider)}, connected` : `${providerName(provider)}, check API key`)}
        aria-label={`Provider: ${providerName(provider)}`}
        aria-haspopup="menu" aria-expanded={providerOpen}
        style={{ display: "flex", alignItems: "center", gap: 7, maxWidth: 200, height: 26, padding: "0 9px 0 8px", borderRadius: "var(--radius-lg)", border: "var(--line-w) solid transparent", background: providerOpen ? "var(--bg-hover)" : "transparent", color: providerOpen ? "var(--fg-strong)" : "var(--fg-subtle)", cursor: "default", transition: "color var(--motion-fast) var(--ease-out), background var(--motion-fast) var(--ease-out)" }}
        onMouseEnter={(e) => { e.currentTarget.style.color = "var(--fg-strong)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
        onMouseLeave={(e) => { if (!providerOpen) { e.currentTarget.style.color = "var(--fg-subtle)"; e.currentTarget.style.background = "transparent"; } }}>
        <ProviderLogo id={provider} size={14} />
        <span className={isAutoProvider(provider) ? undefined : "klide-composer-provider-name"} style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{providerName(provider)}</span>
        <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, color: "var(--fg-dim)" }}><path d="M6 9l6 6 6-6" /></svg>
      </button>
      {providerPresence.mounted && shownProviderMenuPos && createPortal(
        <div ref={providerMenuRef} style={{ position: "fixed", top: shownProviderMenuPos.top, bottom: shownProviderMenuPos.bottom, left: shownProviderMenuPos.left, zIndex: Z.popover }}>
          {/* One eyebrow per stack; its rows open in a card beside it
              (StackSideMenu, shared with Focus's picker). Rows that can't run
              yet are quieted, and a keyless API row leads to Settings. */}
          <StackSideMenu
            leaving={providerPresence.leaving}
            origin={shownProviderMenuPos.bottom !== undefined ? "bottom left" : "top left"}
            stacks={providerMenuStacks(providerMenuState.groups, {
              active: provider,
              select: selectProvider,
              // No key Rust can resolve → the row can't run. Quiet it and (when
              // the host wired Settings) send the click to API keys instead of
              // selecting a provider that would fail on send.
              openKeySettings: onOpenSettingsSection ? () => { closeProviderMenu(); onOpenSettingsSection("api"); } : undefined,
              install: (id) => { closeProviderMenu(); setInstallFor(id); },
              login: (id) => { closeProviderMenu(); setLoginFor(id); },
            })}
          />
        </div>,
        document.body
      )}
    </div>
  );

  return (
    <div className={`klide-btw-layout${btw?.parentId === currentId ? " has-side" : ""}${sidePanelOpen ? " is-open" : ""}`} style={btw?.parentId === currentId ? { width: "100%", height: "100%", minWidth: 0 } : { display: "contents" }}>
    {sessionKey && (
      <PreviewBinding sessionKey={sessionKey} availableWidth={variant === "focus" ? workspaceSpace || canvasWidth : undefined} onWidth={setPreviewWidth} agent={providerDelegatesWork ? providerName(provider) : KIT_NAME}
        onSend={(task) => { void send({ origin: "card", text: task, mode: goalOrPlan() }); }} />
    )}
    {lightboxImage && createPortal(
      <div
        ref={lightboxRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Image preview"
        onClick={() => setLightboxImage(null)}
        // One definite grid track, not an auto one: a percentage max-height on
        // the image resolves against the track, and an auto track sized by a
        // tall screenshot would resolve it against the image itself — so the
        // picture kept its natural height and spilled past the window.
        style={{ position: "fixed", inset: 0, zIndex: Z.modal, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: "minmax(0, 1fr)", placeItems: "center", background: "var(--modal-scrim)", padding: 40, cursor: "zoom-out" }}
      >
        <img src={lightboxImage} alt="Attached image" style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", borderRadius: 8, boxShadow: "0 12px 48px rgba(0, 0, 0, 0.4)" }} />
      </div>,
      document.body,
    )}
    <div className="klide-btw-columns">
    <aside
      ref={conversationRef}
      className={`${variant === "focus" ? "klide-focus-ai-surface" : "floating-panel"}`}
      aria-label="AI conversation"
      tabIndex={-1}
      onPointerDownCapture={(e) => {
        promoteDesignOpener(openDesign);
        if (!delegateSession && e.target instanceof Element && !e.target.closest("button, a, input, textarea, select, summary, [tabindex='0'], [contenteditable='true']")) {
          e.currentTarget.focus({ preventScroll: true });
        }
      }}
      style={{ minWidth: 0, width: fill ? "100%" : width, height: fill ? "100%" : undefined, margin: fill ? 0 : "4px 4px 4px 0", display: fill || visible ? "flex" : "none", flexDirection: "column", flexShrink: 0, overflow: "hidden" }}
      onKeyDownCapture={(e) => {
        if (!delegateSession && e.key === "Escape" && conversationSearchRef.current?.dismiss()) {
          e.preventDefault(); e.stopPropagation(); return;
        }
        if (!delegateSession && conversationSearchRef.current && (e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "f") {
          e.preventDefault(); e.stopPropagation(); conversationSearchRef.current?.find();
        }
      }}
      onDragOver={(e) => { if (canAttachFiles && Array.from(e.dataTransfer?.types ?? []).includes("Files")) { e.preventDefault(); setFileDragOver(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFileDragOver(false); }}
      onDrop={(e) => {
        if (!canAttachFiles) return;
        e.preventDefault();
        setFileDragOver(false);
        const files = Array.from(e.dataTransfer?.files ?? []);
        if (files.length) void addFiles(files);
      }}>
      {!sideQuestionParent && <SideQuestionToggle conversationId={currentId} invokedFor={btw?.parentId} open={!!sidePanelOpen} hasHistory={sidePanelHasHistory} working={sidePanelWorking}
        panelId={sidePanelId} onOpen={() => openSideQuestion()} />}
      {fileDragOver && canAttachFiles && (
        <div aria-hidden="true" style={{ position: "absolute", inset: 0, zIndex: 45, pointerEvents: "none", display: "grid", placeItems: "center", background: "color-mix(in srgb, var(--accent-soft) 55%, transparent)", border: "2px dashed var(--accent)", borderRadius: "inherit" }}>
          <div style={{ fontSize: 13, fontWeight: 500, color: "var(--accent-strong)", background: "var(--bg-elevated)", padding: "6px 12px", borderRadius: "var(--radius-md)", border: "var(--hairline)" }}>{photoGate.dropHint}</div>
        </div>
      )}
      {variant !== "focus" ? (
      <header
        style={{ padding: "8px 10px", fontSize: 11, color: "var(--fg-subtle)", fontWeight: 500, borderBottom: "var(--hairline)", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, position: "relative", zIndex: 40 }}
      >
        {providerControl}
        {isLocalProvider && (serverError || (!serverStarting && !serverRunning)) ? (
          <div
            title={serverError ?? `${providerName(provider)} stopped`}
            style={{
              justifySelf: "center",
              display: "flex",
              alignItems: "center",
              gap: 5,
              fontSize: 11,
              color: serverError ? "var(--danger)" : "var(--fg-dim)",
            }}
          >
            {serverError ?? "Stopped"}
          </div>
        ) : null}
        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
          {(() => {
            // What this panel can do with its conversation. A CLI's own
            // terminal session keeps its words in the terminal, not in
            // `msgs`, so the actions that read the conversation are not
            // offered there rather than shown and never enabled.
            const readsConversation = !delegateSession;
            const canSummarize = readsConversation && !!workspaceRoot && !!onMemoryWritten;
            const canSaveSkill = readsConversation && !!workspaceRoot;
            const canOpenInFocus = readsConversation && !!onOpenInFocus;
            if (!onDuplicate && !canSummarize && !canSaveSkill && !canOpenInFocus) return null;
            const item = (opts: { label: string; icon: ReactNode; disabled?: boolean; busy?: boolean; title?: string; onSelect: () => void }) => (
              <button
                role="menuitem"
                disabled={opts.disabled}
                title={opts.title}
                onClick={() => { if (opts.disabled) return; closeActionsMenu(); opts.onSelect(); }}
                style={menuActionStyle(!!opts.disabled)}
                onMouseEnter={(e) => { if (!opts.disabled) e.currentTarget.style.background = "var(--bg-hover)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
              >
                <span style={{ ...menuActionIconStyle, color: opts.busy ? "var(--accent-strong)" : "currentColor" }}>{opts.icon}</span>
                <span style={{ flex: 1 }}>{opts.label}</span>
              </button>
            );
            return (
              <>
                <button
                  ref={actionsTriggerRef}
                  onClick={() => (actionsOpen ? closeActionsMenu() : openActionsMenu())}
                  title="More actions"
                  aria-label="More actions"
                  aria-haspopup="menu"
                  aria-expanded={actionsOpen}
                  style={{ width: 26, height: 22, display: "grid", placeItems: "center", borderRadius: "var(--radius-sm)", color: actionsOpen ? "var(--fg-strong)" : "var(--fg-subtle)", background: actionsOpen ? "var(--bg-hover)" : "transparent" }}
                  onMouseEnter={(e) => { e.currentTarget.style.color = "var(--fg-strong)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                  onMouseLeave={(e) => { if (!actionsOpen) { e.currentTarget.style.color = "var(--fg-subtle)"; e.currentTarget.style.background = "transparent"; } }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <circle cx="5" cy="12" r="1.6" />
                    <circle cx="12" cy="12" r="1.6" />
                    <circle cx="19" cy="12" r="1.6" />
                  </svg>
                </button>
                {actionsOpen && actionsMenuPos && createPortal(
                  <div
                    ref={actionsMenuRef}
                    role="menu"
                    className="popover-enter"
                    style={{
                      position: "fixed",
                      top: actionsMenuPos.top,
                      left: actionsMenuPos.left,
                      width: ACTIONS_MENU_WIDTH,
                      padding: 5,
                      borderRadius: "var(--radius-md)",
                      border: "var(--line-w) solid var(--border-strong)",
                      background: "var(--bg-float)",
                      boxShadow: "0 14px 34px rgba(38, 38, 32, 0.16)",
                      zIndex: Z.popover,
                    }}
                  >
                    {canOpenInFocus && item({
                      label: "Open in Focus",
                      icon: <ExpandIcon size={15} />,
                      disabled: msgs.length === 0,
                      title: msgs.length === 0 ? "Start a conversation first" : "Continue this conversation on Focus's canvas",
                      onSelect: () => {
                        // Save now rather than on the debounce, so Focus
                        // resumes the conversation as it stands.
                        const snapshot = snapshotConversationSession(conversationSessionRef.current);
                        if (snapshot) setConversations(persistConversation(snapshot));
                        onOpenInFocus!(currentId);
                      },
                    })}
                    {onDuplicate && item({
                      label: "Duplicate panel",
                      icon: <CopyIcon size={15} />,
                      onSelect: () => onDuplicate({ provider, model }),
                    })}
                    {canSummarize && item({
                      label: summarizing ? "Saving..." : "Save to Foundations",
                      icon: <MemoryIcon size={15} />,
                      busy: summarizing,
                      disabled: summarizing || msgs.length === 0,
                      title: msgs.length === 0 ? "Start a conversation first" : "Summarize and write to .klide/memory/",
                      onSelect: () => void runSummarize(),
                    })}
                    {canSaveSkill && item({
                      label: generatingSkill ? "Generating skill..." : "Save as skill",
                      icon: <SparkleIcon size={15} />,
                      busy: generatingSkill,
                      disabled: generatingSkill || msgs.length < 2,
                      title: msgs.length < 2 ? "Need at least one exchange to detect a pattern" : "Save this session as a reusable skill",
                      onSelect: () => void runGenerateSkill(),
                    })}
                  </div>,
                  document.body,
                )}
              </>
            );
          })()}
          <ConversationHistory conversations={conversations} currentId={currentId} historyOpen={historyOpen} setHistoryOpen={setHistoryOpen} onSelect={loadConversation} onDelete={deleteConversation} />
          <button onClick={newConversation} title="New conversation" aria-label="New conversation" style={{ width: 26, height: 22, display: "grid", placeItems: "center", borderRadius: "var(--radius-sm)", color: "var(--fg-subtle)", background: "transparent" }}
            onMouseEnter={(e) => { e.currentTarget.style.color = "var(--fg-strong)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
            onMouseLeave={(e) => { e.currentTarget.style.color = "var(--fg-subtle)"; e.currentTarget.style.background = "transparent"; }}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 5v14" /><path d="M5 12h14" /></svg>
          </button>
          {onClose && (
            <button onClick={onClose} title="Close panel" aria-label="Close panel" style={{ width: 26, height: 22, display: "grid", placeItems: "center", borderRadius: "var(--radius-sm)", color: "var(--fg-subtle)", background: "transparent" }}
              onMouseEnter={(e) => { e.currentTarget.style.color = "var(--fg-strong)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
              onMouseLeave={(e) => { e.currentTarget.style.color = "var(--fg-subtle)"; e.currentTarget.style.background = "transparent"; }}>
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
            </button>
          )}
        </div>
      </header>
      ) : null}


      <div ref={canvasRef} style={{ position: "relative", flex: 1, minHeight: 0, display: "flex" }}>
        {!delegateSession && msgs.length > 0 && (
          <ConversationSearchBar key={currentId} ref={conversationSearchRef} messages={msgs}
            insetRight={variant === "focus" ? focusGutterRight : undefined}
            onReveal={revealConversationMessage} onCloseSearch={messageReveal.clear} />
        )}

        <div
          ref={scrollRef}
          data-transcript-scroller
          data-conversation-id={currentId ?? undefined}
          data-delegate={delegateSession || undefined}
          onScroll={updateStickFromScroll}
          style={{ flex: 1, overflowX: "hidden", overflowY: delegateSession ? "hidden" : "auto", padding: delegateSession ? 0 : variant === "focus" ? `14px ${focusGutterRight} ${16 + focusFade + todoDockHeight}px ${focusGutterLeft}` : `10px 12px ${12 + todoDockHeight}px`, transition: "padding 420ms cubic-bezier(0.32, 0.72, 0, 1)", maskImage: focusFade && !delegateSession ? `linear-gradient(to bottom, black calc(100% - ${focusFade}px), transparent)` : undefined, WebkitMaskImage: focusFade && !delegateSession ? `linear-gradient(to bottom, black calc(100% - ${focusFade}px), transparent)` : undefined, fontSize: variant === "focus" ? 13.5 : 13, display: delegateSession ? "flex" : msgs.length === 0 ? "grid" : "block", placeItems: !delegateSession && msgs.length === 0 ? "center" : undefined, minWidth: 0, minHeight: 0, overscrollBehavior: "contain", overflowAnchor: "none", ["--reading-bleed" as string]: `${Math.round(readingBleed)}px`, ["--transcript-fade-bottom" as string]: `${focusFade && !delegateSession ? focusFade : 0}px` } as CSSProperties}
        >
        {delegateSession ? (
          <DelegateTerminalSurface
            sessionId={delegateSessionId(currentId, provider)}
            providerId={provider}
            provider={providerName(provider)}
            workspaceRoot={workspaceRoot}
            parentRunId={runView.activeRunId ?? currentId}
            resumeSessionId={handoffSpawn?.resumeSessionId ?? null}
            // The spawn model comes from the per-provider store, NOT the
            // `model` prop: on relaunch the prop is App's last value for the
            // panel and can belong to another provider entirely (`claude
            // --model pierreprudh/lfm2.5…` shipped that way once), and the
            // surface spawns on mount — before the models-load effect can
            // heal the prop. The store is written on every in-session pick,
            // so it is "the model last used with THIS provider" — and with no
            // usable pick, the newest star, as a provider switch lands. Only
            // then the CLI's own default, which for OpenCode is a free model
            // a workspace's privacy settings may refuse.
            model={switchModelForProvider(provider)}
            // The effort follows that same model: it is only meaningful
            // paired with the model it was picked for, and only when the CLI
            // published it (`reflectionLevel` is already filtered to the set).
            effort={switchModelForProvider(provider) === model ? reflectionLevel ?? null : null}
            task={handoffSpawn?.task ?? null}
            machineId={remoteMachine}
          />
        ) : (
          <>
        {msgs.length === 0 && !serverStarting && sideQuestionParent && (
          <p className="klide-btw-empty">Ask without interrupting</p>
        )}
        {msgs.length === 0 && !serverStarting && !sideQuestionParent && (
          <div style={{ width: "min(300px, 86%)", textAlign: "center", color: "var(--fg-subtle)", lineHeight: 1.55, transform: "translateY(-10px)" }}>
            <div style={{ width: 38, height: 38, margin: "0 auto 14px", display: "grid", placeItems: "center" }}>
              <KlideMark size={34} />
            </div>
            <div style={{ color: "var(--fg-strong)", fontSize: 14, fontWeight: 500, marginBottom: 6 }}>{workspaceRoot ? <>Ask {KIT_NAME}<span style={{ marginLeft: 8, color: "var(--fg-subtle)", fontWeight: 400 }}>{KIT_ROLE}</span></> : "Open a workspace"}</div>
            <div style={{ fontSize: 12 }}>{workspaceRoot ? (providerDelegatesWork ? `Delegate workspace tasks to ${providerName(provider)}.` : `Read, reason, and propose edits with ${providerName(provider)}.`) : "Open a folder to enable local agent mode."}</div>
            {workspaceRoot && !providerDelegatesWork && (
              <div style={{ marginTop: 16, display: "flex", flexDirection: "column", gap: 6 }}>
                {[
                  "Explain what this project does and how it's structured",
                  "Find and fix a bug in @",
                  "Add a test for @",
                ].map((p) => (
                  <button
                    key={p}
                    onClick={() => {
                      setInput(p);
                      requestAnimationFrame(() => {
                        const ta = taRef.current;
                        if (ta) { ta.focus(); ta.setSelectionRange(p.length, p.length); }
                      });
                    }}
                    style={{ display: "block", width: "100%", textAlign: "left", padding: "7px 10px", borderRadius: "var(--radius-sm)", border: "var(--hairline)", background: "var(--bg-elevated)", color: "var(--fg)", fontSize: 12, lineHeight: 1.4, cursor: "default", transition: "background var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out)" }}
                    onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.borderColor = "var(--border-strong)"; }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = "var(--bg-elevated)"; e.currentTarget.style.borderColor = "var(--border)"; }}
                  >
                    {p}
                  </button>
                ))}
                <div style={{ marginTop: 4, fontSize: 11, color: "var(--fg-subtle)" }}>Type <b style={{ fontWeight: 600 }}>@</b> to attach a file, <b style={{ fontWeight: 600 }}>/</b> for commands</div>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 12,
                    marginTop: 8,
                    fontSize: 11,
                    color: "var(--fg-subtle)",
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <Kbd keys={keysFor("ai-send")} /> Send
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <Kbd keys={keysFor("ai-toggle-mode")} /> Mode
                  </span>
                </div>
              </div>
            )}
          </div>
        )}
        {!delegateSession && !showSkeleton && !screenOnly && transcriptStart > 0 && (
          <div style={{ textAlign: "center", margin: "4px 0 16px" }}>
            <button type="button" onClick={showEarlierMessages}
              style={{ border: "var(--hairline)", borderRadius: "var(--radius-sm)", background: "var(--bg-elevated)", color: "var(--fg-subtle)", padding: "6px 12px", fontSize: 12, cursor: "default" }}>
              Show earlier messages
            </button>
          </div>
        )}
        {showSkeleton ? <TranscriptSkeleton /> : (
        <ObserverConnections msgs={msgs}>
        {stackToolRuns(msgs.map((m, i) => {
          // Keep absolute indices for retry, branching, tool groups, and
          // observer slots, but do not construct older message bodies.
          if (i < transcriptStart || i >= transcriptEnd) return null;
          if (m.role === "system" && m.completion) {
            const completion = m.completion;
            // In Focus the latest result waits in the island column instead,
            // under the plan it came from (see the column below). A row per
            // finished turn down the transcript would say it many times.
            if (variant === "focus") return null;
            return <CompletionCard key={i} completion={completion} disabled={streaming} onOpenDesign={workspaceRoot ? openDesign : undefined}
              compact={canvasWidth > 0 && canvasWidth < 300}
              onReview={!remoteMachine && onReviewChanges ? (path) => onReviewChanges({ runId: completion.runId, title: "Run changes", path }) : undefined}
              onOpenArtifact={!remoteMachine && onOpenArtifact ? (path) => onOpenArtifact({ runId: completion.runId, path, documents: documentSet(completion) }) : undefined}
              onPreviewArtifact={remoteMachine ? undefined : onPreviewArtifact}
              loadChanges={listCheckpoints}
              revert={completionRevert(completion)}
              checkpointsVersion={checkpointsVersion}
            />;
          }
          // "Last" means the tail of the *exchange*, not of the array. Turns
          // typed ahead sit below the answer they're waiting on, and counting
          // them here would take the caret off a streaming answer, stop a
          // running tool row from reading as running, and move the revert slot
          // off the run that owns it — all while the run is still going.
          const following = msgs[i + 1];
          const isLast = i === lastExchangeIndex || (i + 1 === lastExchangeIndex && following?.role === "system" && (!!following.completion || !!following.runStopped));
          // A background subagent's report bubble is empty while its child
          // works, but it is its own surface (an @role header + watcher), never
          // the main answer's "not yet started" dots.
          const placeholder = assistantPlaceholder(m, streaming, isLast);
          if (placeholder === "hidden") return null;
          const isAssistantPlaceholder = m.role === "assistant" && placeholder === "working";
          const previous = msgs[i - 1];
          const activeToolRunning =
            streaming &&
            isLast &&
            m.role === "tool" &&
            /^Running /.test(m.content);
          const isStreamingActive = streaming && isLast && m.role === "assistant" && m.content !== "";
          // A tail that has only reasoned so far is live too — the thinking
          // header wears the shimmer + timer for it. Kept apart from
          // `isStreamingActive`, which also draws the text caret.
          const isThinkingActive = streaming && isLast && m.role === "assistant" && m.content === "" && !!m.thinking;
          // Messages above the last compaction marker are kept for reference but
          // no longer in the model's context — dim them so that's legible.
          // A run-start marker sits under the turn's message: that message is
          // what the summary served, not part of what it folded.
          const dimmedBefore = compactionMarkerIdx > 0 && msgs[compactionMarkerIdx - 1]?.role === "user" ? compactionMarkerIdx - 1 : compactionMarkerIdx;
          const dimmed = compactionMarkerIdx > 0 && i < dimmedBefore;

          if (m.role === "user") {
            // A wake turn has nothing to show; the response it produces opens
            // with the received line that explains it.
            if (m.wake) return null;
            const queued = m.queueState === "queued";
            const running = m.queueState === "running";
            const isEditing = editingIdx === i;
            const imageAtts = m.attachments?.filter((a) => a.dataUri) ?? [];
            // Documents that rode along without being named in the text — a
            // dropped or pasted file. An `@mention` attachment already shows
            // in the message itself, so repeating it here would be noise.
            const editorAtts = (m.attachments ?? []).filter(isEditorAttachment);
            const docAtts = (m.attachments ?? []).filter(
              (a) => !a.dataUri && !isEditorAttachment(a) && !a.mime?.startsWith("image/") && !m.content.includes(a.path),
            );
            // A photo whose bytes the local cache dropped, so that one
            // screenshot could not evict a month of history (see
            // SNAPSHOT_IMAGE_BUDGET). Name it rather than let it vanish: the
            // full image is still in this run's transcript on disk.
            const omittedAtts = (m.attachments ?? []).filter(
              (a) => !a.dataUri && a.mime?.startsWith("image/"),
            );
            const hasText = m.content.trim().length > 0;
            const ciPrompt = parseCiWatchPrompt(m.content);
            const mentionTurn = i === 0 && !ciPrompt ? parseMentionTurn(m.content) : null;
            // The mark belongs to the message, not to the top of the turn. It
            // rides beside the bubble — or beside the attachment strip when a
            // turn carries no text — the way the response mark rides beside an
            // answer's first line, nudged down so it centres on that line
            // rather than on the bubble's padding.
            const asker = showAskerAvatar ? (
              <div style={{ flexShrink: 0, marginTop: hasText || isEditing ? 6 : 0 }}>
                <AskerMark username={username} avatarUrl={avatarUrl} />
              </div>
            ) : null;
            // Everything the mark does not sit beside keeps its right edge in
            // line with the bubble's, so the column stays one edge, not two.
            // No mark, no gutter — the bubbles take the edge back.
            const askerGutter = showAskerAvatar ? 32 : 0;
            const beside = (node: ReactNode) => (
              <div style={{ display: "flex", width: "100%", maxWidth: "88%", gap: 10, alignItems: "flex-start", justifyContent: "flex-end" }}>
                {node}
                {asker}
              </div>
            );
            const imagesBlock = imageAtts.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, justifyContent: "flex-end", maxWidth: hasText ? "88%" : "100%", paddingRight: hasText ? askerGutter : 0, marginBottom: hasText || docAtts.length > 0 ? 6 : 0 }}>
                {imageAtts.map((a, gi) => (
                  <button
                    key={gi}
                    type="button"
                    title="Open image"
                    aria-label={`Open ${a.path || "image"}`}
                    onClick={() => setLightboxImage(a.dataUri ?? null)}
                    style={{ padding: 0, width: 92, height: 92, border: "var(--hairline)", borderRadius: "var(--radius-lg)", overflow: "hidden", background: "var(--bg-elevated)", cursor: "zoom-in", flexShrink: 0, display: "block" }}
                  >
                    <img src={a.dataUri} alt={a.path || "Attached image"} loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                  </button>
                ))}
              </div>
            );
            const omittedBlock = omittedAtts.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, justifyContent: "flex-end", maxWidth: hasText ? "88%" : "100%", paddingRight: hasText ? askerGutter : 0, marginBottom: hasText || docAtts.length > 0 ? 6 : 0 }}>
                {omittedAtts.map((a, gi) => (
                  <div
                    key={gi}
                    title={`${a.path} — kept in this run's transcript, not in local history`}
                    style={{ width: 92, height: 92, display: "grid", placeContent: "center", justifyItems: "center", gap: 5, padding: 8, border: "var(--hairline)", borderRadius: "var(--radius-lg)", background: "var(--bg-elevated)", color: "var(--fg-subtle)", fontSize: 11, lineHeight: 1.3, textAlign: "center", overflow: "hidden", flexShrink: 0 }}
                  >
                    <FileTypeIcon name={a.path} size={18} />
                    <span style={{ maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {a.path.split("/").pop() || a.path}
                    </span>
                  </div>
                ))}
              </div>
            );
            // The composer's card, read-only: a dropped file looks the same
            // after it was sent as it did staged, and a kept PDF opens again.
            const docsBlock = docAtts.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "flex-end", maxWidth: hasText ? "88%" : "100%", paddingRight: hasText ? askerGutter : 0, marginBottom: hasText ? 6 : 0 }}>
                {docAtts.map((a, gi) => <AttachmentCard key={gi} attachment={a} />)}
              </div>
            );
            // A turn that reopens the thread after a silence says when — the
            // first turn, and any turn an hour or a day after the last word
            // (`turnStamps.ts`). Centered and dim: a place marker, not a row.
            const stamp = stampBefore(msgs, i) && m.ts !== undefined ? formatDayStamp(m.ts) : null;
            return (
              <Fragment key={i}>
              {stamp && (
                <div className="ai-msg-in" style={{ textAlign: "center", margin: "26px 0 2px", fontSize: 11.5, color: "var(--fg-dim)", letterSpacing: "0.01em", userSelect: "none" }}>
                  {stamp}
                </div>
              )}
              <div className="ai-msg-in" style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", margin: "14px 0 12px", opacity: dimmed ? 0.4 : undefined, transition: "opacity var(--motion-med) var(--ease-out)" }}>
                {m.subagent && (
                  <div style={{ marginBottom: 4, paddingRight: askerGutter + 2, fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 500, letterSpacing: "0.01em", color: "var(--accent-strong)", userSelect: "none" }}>
                    @{m.subagent}
                  </div>
                )}
                {isEditing ? (
                  beside(
                    <textarea
                      autoFocus
                      value={editingDraft}
                      onChange={(e) => setEditingDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); commitEdit(i); }
                        else if (e.key === "Escape") { e.preventDefault(); cancelEdit(); }
                      }}
                      onBlur={() => commitEdit(i)}
                      rows={Math.max(1, Math.min(10, editingDraft.split("\n").length))}
                      style={{ maxWidth: "100%", width: "min(440px, 100%)", minWidth: 0, resize: "none", font: "inherit", fontSize: 14, lineHeight: 1.58, padding: "8px 12px", borderRadius: "var(--radius-lg) var(--radius-lg) 4px var(--radius-lg)", border: "1px solid color-mix(in srgb, var(--accent) 50%, var(--border))", background: "var(--accent-soft)", color: "var(--fg-strong)", whiteSpace: "pre-wrap", wordBreak: "break-word", boxSizing: "border-box" }}
                    />,
                  )
                ) : (
                  <>
                    {hasText ? imagesBlock : null}
                    {hasText ? omittedBlock : null}
                    {hasText ? docsBlock : null}
                    {hasText && ciPrompt ? (
                      // A CI watch firing's opening message: the facts as a
                      // card; the instructions and log are for the model.
                      beside(<div style={{ flex: 1, minWidth: 0 }}><CiFailureCard ci={ciPrompt} workspaceRoot={workspaceRoot} runId={currentId} /></div>)
                    ) : hasText && mentionTurn ? (
                      // A klide-bot "Look into it": the PR and the question as a card.
                      beside(<div style={{ flex: 1, minWidth: 0 }}><MentionCard turn={mentionTurn} workspaceRoot={workspaceRoot} /></div>)
                    ) : hasText ? (
                      beside(
                        <div
                          style={{ minWidth: 0, background: queued ? "color-mix(in srgb, var(--accent-soft) 48%, var(--bg))" : "var(--accent-soft)", color: queued ? "var(--fg-subtle)" : "var(--fg-strong)", border: (queued || running) ? "var(--line-w) solid color-mix(in srgb, var(--accent) 36%, var(--border))" : "var(--line-w) solid transparent", borderRadius: "var(--radius-lg) var(--radius-lg) 4px var(--radius-lg)", padding: "8px 12px", fontSize: 14, lineHeight: 1.58, whiteSpace: "pre-wrap", wordBreak: "break-word", opacity: queued ? 0.82 : 1 }}>
                          {sideQuestionParent ? renderPlainLinks(m.content) : <SideQuestionText text={m.content} onOpen={() => openSideQuestion()} />}
                        </div>,
                      )
                    ) : (
                      beside(
                        <div style={{ minWidth: 0, display: "flex", flexDirection: "column", alignItems: "flex-end" }}>
                          {imagesBlock}
                          {omittedBlock}
                          {docsBlock}
                        </div>,
                      )
                    )}
                  </>
                )}
                {!isEditing && <SentEditorContext attachments={editorAtts} paddingRight={askerGutter + 2} />}
                {queued && backgroundWait && (
                  <div style={{ paddingRight: askerGutter, marginTop: 6, display: "flex", justifyContent: "flex-end", alignItems: "baseline", gap: 10, fontSize: 12, color: "var(--fg-subtle)" }}>
                    <span>Sends when {backgroundWait.on} finishes</span>
                    <button
                      type="button"
                      title="Stop the background work and send this now"
                      onClick={() => controller.interrupt()}
                      style={{ background: "none", border: "none", padding: 0, font: "inherit", color: "var(--fg-muted)", cursor: "default" }}
                    >
                      Send now
                    </button>
                  </div>
                )}
                {!queued && !running && hasText && !isEditing && (
                  <div style={{ paddingRight: askerGutter }}>
                    <MessageActions
                      role="user"
                      copied={copiedIdx === i}
                      disabled={streaming}
                      onCopy={() => { void navigator.clipboard?.writeText(m.content); setCopiedIdx(i); window.setTimeout(() => setCopiedIdx((c) => (c === i ? null : c)), 1400); }}
                      onRetry={() => retryFromMessage(i)}
                      onBranch={() => branchFromMessage(i)}
                      onBranchInWorktree={onForkConversationInWorktree ? () => branchMessageInWorktree(i) : undefined}
                      onEdit={() => editMessage(i)}
                      onDelete={() => deleteMessage(i)}
                    />
                  </div>
                )}
                {!isEditing && hasText && !queued && !running && (m.ts !== undefined || m.tokenInfo) && (
                  <div
                    className="klide-msg-meta"
                    title={m.tokenInfo ? (m.tokenInfo.exact ? "Exact count from the model's tokenizer" : "Estimate — this provider has no tokenizer endpoint") : undefined}
                    style={{ marginTop: 3, paddingRight: askerGutter, display: "flex", gap: 12, fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--fg-dim)", letterSpacing: "0.02em", userSelect: "none" }}
                  >
                    {m.ts !== undefined && <span>{formatClock(m.ts)}</span>}
                    {m.tokenInfo && <span>{m.tokenInfo.exact ? "" : "~"}{m.tokenInfo.count.toLocaleString()} tokens</span>}
                  </div>
                )}
              </div>
              </Fragment>
            );
          }

          if (m.role === "tool") {
            // The call above already drew this result under itself.
            if (toolPairing.claimed.has(i)) return null;
            return <div key={i} className="ai-msg-in" style={{ margin: activeToolRunning ? "2px 0 3px 32px" : "1px 0 2px 32px", opacity: dimmed ? 0.4 : undefined, transition: "opacity var(--motion-med) var(--ease-out)" }}>{renderMessageBody(m, activeToolRunning)}</div>;
          }

          // A delivery belongs above the whole response, outside the tool
          // disclosure so collapsing the work cannot hide the question.
          if (m.role === "system" && m.steering) {
            const delivery = parseDeliveryReason(m.steering.reason);
            return (
              <div key={i} data-observer-row={i} className={delivery ? "ai-msg-in ai-inbox-delivery" : "ai-msg-in"}
                style={delivery ? undefined : { margin: "8px 0 8px 32px" }}>
                {renderMessageBody(m, false, { workspaceRoot })}
              </div>
            );
          }

          // Observer completion is a boundary marker, not an assistant turn.
          // Keep it in the conversation flow without assigning it Klide's
          // response mark; the actual follow-up answer below owns that mark.
          // It is machinery, so it sits on the tool rows' indent — one step
          // (14px) inside the prose edge — not flush with the answer.
          if (m.role === "system" && (m.observer || m.workerReport)) {
            return (
              <div key={i} data-observer-row={i} tabIndex={0} className="ai-msg-in" style={{ margin: "12px 0 5px 46px", color: "var(--fg-dim)", fontSize: 12 }}>
                {renderMessageBody(m)}
              </div>
            );
          }

          // A failure stays visible beside the activity that produced it;
          // stackToolRuns moves this node above the answer when a fold exists.
          // Try again only on the conversation's last word: once anything
          // follows, continuing from the failure would answer out of order.
          if (m.role === "system" && m.runError) {
            const canTryAgain = !!m.runError.retryable && i === lastExchangeIndex;
            return (
              <div key={i} className="ai-msg-in" style={{ margin: "6px 0 10px 32px" }}>
                <RunFailedRow message={m.runError.message} hasOutput={runFailures.get(i)?.hasOutput} onTryAgain={canTryAgain ? () => void continueAfterFailure() : undefined} disabled={streaming} />
                <MessageMeta {...responseStatsByRow.get(i)} />
              </div>
            );
          }

          if (m.role === "system" && m.runStopped) {
            return (
              <div key={i} className="ai-msg-in" style={{ margin: "6px 0 10px 32px", color: "var(--fg-subtle)", fontSize: 12 }}>
                <div role="status">Stopped</div>
                <MessageMeta {...responseStatsByRow.get(i)} />
              </div>
            );
          }

          // Interrupted marker: the turn above died with the app. Same row
          // family as the failure line, drawn here rather than through
          // `renderMessageBody` because Retry is this panel's resend.
          if (m.role === "system" && m.runInterrupted) {
            return (
              <div key={i} className="ai-msg-in" style={{ margin: "16px 0 10px" }}>
                <div style={{ display: "flex", justifyContent: "center" }}><RunInterruptedRow onRetry={() => retryFromMessage(i)} disabled={streaming} /></div>
                <MessageMeta {...responseStatsByRow.get(i)} />
              </div>
            );
          }

          // Compaction marker: a system event, not an assistant utterance. The
          // automatic one draws its own mark in the gutter column, like a
          // response's, so it lines up with the rows around it.
          if (m.role === "system" && m.compaction) {
            const manual = m.compaction.source === "manual";
            return (
              <div key={i} className="ai-msg-in" style={{ margin: manual ? "4px 0" : "6px 0 8px" }}>
                {renderMessageBody(m)}
              </div>
            );
          }

          // One avatar per response: multi-turn tool runs produce several
          // consecutive assistant/tool messages — only the first assistant
          // message after a user message carries Kit's K mark; the rest get a
          // 22px spacer so bodies stay column-aligned with tool rows.
          const prevMsg = msgs[i - 1];
          const isResponseStart =
            (!!(m.role === "assistant" && m.missionReportId) || !prevMsg || (prevMsg.role !== "assistant" && prevMsg.role !== "tool")) &&
            // …unless a folded run's header is already wearing this turn's
            // mark, in which case this row draws the spacer and keeps the
            // column aligned without a second one.
            !toolRunMarkOwners.has(i);
          // Per-message actions belong on the *final* answer of a response, not
          // on intermediate narration turns ("OK, let me look…") that are
          // followed by more tool calls — otherwise the icon row appears in the
          // middle of a multi-turn run. A response ends when the next message is
          // a user turn (or there is none) — but a *queued* turn hasn't been
          // asked yet. Typing ahead while the agent works would otherwise stamp
          // the running answer as finished and hand it its copy/retry row
          // mid-run, which is the one thing this rule exists to prevent.
          const nextMsg = msgs[i + 1];
          // An observer wake continues this response rather than opening a
          // new one — the person asked nothing in between — so once the
          // follow-up lands, the icon row moves to it. Each answer keeps its
          // own stats line; only the actions are one per response.
          const afterCompletion = nextMsg?.role === "system" && nextMsg.completion ? msgs[i + 2] : nextMsg;
          const observerFollows = afterCompletion?.role === "system" && (!!afterCompletion.observer || !!afterCompletion.workerReport);
          const isResponseEnd = !observerFollows && (!nextMsg || (nextMsg.role === "system" && (!!nextMsg.completion || !!nextMsg.runStopped)) || (nextMsg.role === "user" && nextMsg.queueState !== "queued"));
          const mark = isResponseStart && m.role === "assistant" ? responseMark(m) : null;
          // This turn's results, handed to its call rows. A result is live
          // while it is the exchange's tail and still says "Running".
          let attachedResults: Map<string, AttachedResult> | undefined;
          const mine = toolPairing.byCall.get(i);
          if (mine) {
            attachedResults = new Map();
            for (const [key, j] of mine) {
              const r = msgs[j];
              if (r.role !== "tool") continue;
              attachedResults.set(key, { msg: r, active: streaming && j === lastExchangeIndex && /^Running /.test(r.content) });
            }
          }
          return (
            <div key={i} data-observer-row={i} className="ai-msg-in" style={{ display: "flex", flexWrap: "wrap", gap: 10, margin: isResponseStart ? "14px 0 8px" : "3px 0", opacity: dimmed ? 0.4 : undefined, transition: "opacity var(--motion-med) var(--ease-out)" }}>
              {isResponseStart ? (
                // A brand mark is worn bare — no disc, no ring, no tile, the
                // rule every other pairing in the app follows. Klide's own mark
                // is a brand mark too, so an unstamped response wears the app
                // logo bare rather than a hand-typed initial in a sage disc.
                // Same 22px box either way, so bodies stay column-aligned with
                // the tool rows below them.
                <div aria-hidden="true" data-observer-logo={i} style={{ flexShrink: 0, width: 22, height: 22, marginTop: 1, display: "grid", placeItems: "center" }}>
                  {m.role === "assistant" && m.missionReportId ? null : mark ? mark.node : <KlideMark size={20} />}
                </div>
              ) : (
                <div aria-hidden="true" style={{ flexShrink: 0, width: 22 }} />
              )}
              <div style={{ flex: 1, minWidth: 0, color: "var(--fg-strong)", fontSize: 13, lineHeight: 1.6 }}>
                {isAssistantPlaceholder && !msgs.some((msg, idx) => idx > i && msg.role === "tool" && /^Running /.test(msg.content))
                  ? (m.delegateHeadless
                    ? <WorkingSince since={previous?.role === "user" ? previous.ts : undefined} />
                    : <AssistantPlaceholderLoader />)
                  : !isStreamingActive && m.role === "assistant" && parseConfigUsage(m.content)
                    // Claude Code's `/config` usage is a menu in its terminal
                    // app; headless it is a list, so draw the menu here.
                    ? <CliConfigCard options={parseConfigUsage(m.content)!} workspaceRoot={workspaceRoot} disabled={streaming} onApply={(text) => void send({ origin: "card", text })} />
                    : <>{renderMessageBody(m, isStreamingActive || isThinkingActive, { results: attachedResults, responseCost: responseStatsByRow.get(i)?.responseCost, workspaceRoot, onOpenRun: onOpenRunInMissionControl, thinkingOverride: messageReveal.reasoningIndex === i ? extractThinking(m) : delegationThoughts.get(i), hideThinking: foldedTurns.answers.has(i) && !(messageReveal.reasoningIndex === i && !toolRuns.some(run => run.answer === i)), inRun: foldedTurns.inRun.has(i), questionVerdict: foldedTurns.verdicts.byQuestion.get(i), dropVerdict: foldedTurns.verdicts.replies.has(i) })}</>}
                {!isStreamingActive && !isAssistantPlaceholder && isResponseEnd && m.content?.trim() && (
                  <>
                    <MessageActions
                      role="assistant"
                      copied={copiedIdx === i}
                      disabled={streaming}
                      onCopy={() => { void navigator.clipboard?.writeText(m.content); setCopiedIdx(i); window.setTimeout(() => setCopiedIdx((c) => (c === i ? null : c)), 1400); }}
                      onRetry={() => retryFromMessage(i)}
                      onBranch={() => branchFromMessage(i)}
                      onBranchInWorktree={onForkConversationInWorktree ? () => branchMessageInWorktree(i) : undefined}
                    />
                    {autoMemoryNotice && onOpenMemory && isLast && (
                      <button
                        type="button"
                        className="ai-msg-actions"
                        title={`Review memory draft: ${autoMemoryNotice}`}
                        aria-label="Review memory draft"
                        onClick={() => onOpenMemory()}
                        style={{ display: "inline-flex", alignItems: "center", gap: 5, height: 22, marginTop: 6, padding: "0 7px", borderRadius: "var(--radius-sm)", border: "none", background: "transparent", color: "var(--fg-subtle)", fontSize: 11, cursor: "default", transition: "color var(--motion-fast) var(--ease-out), background var(--motion-fast) var(--ease-out)" }}
                        onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                        onMouseLeave={(e) => { e.currentTarget.style.color = "var(--fg-subtle)"; e.currentTarget.style.background = "transparent"; }}
                      >
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20h9" /><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
                        Review draft
                      </button>
                    )}
                  </>
                )}
              </div>
              <div data-observer-slot={i} className="github-observer-message-slot" />
            </div>
          );
        }).map((node, index) => node == null ? null : (
          <div key={index} data-conversation-message={index} data-settled={index < opened.count || undefined}>{node}</div>
        )))}
        </ObserverConnections>
        )}
        {!delegateSession && !screenOnly && transcriptEnd < msgs.length && <div style={{ textAlign: "center", margin: "12px 0" }}>
          <button type="button" className="conversation-page-button" onClick={() => {
            messageReveal.clear();
            const end = transcriptWindowEnd(msgs, transcriptEnd);
            setTranscriptWindow({ id: currentId, start: transcriptEnd, end: end < msgs.length ? end : null });
            if (scrollRef.current) scrollRef.current.scrollTop = 0;
          }}>Show later messages</button>
        </div>}
        <ConversationObservers key={currentId} runId={currentId} msgs={msgs} messageRoot={scrollRef.current}
          onGithubPresence={onGithubPresence}
          sidebar={variant === "focus" ? { target: observerSidebarTarget, folded: column.planFolded, onUnfold: openSidePanel } : undefined}
          onFollowup={() => {
          if (runView.processing || runView.following) return false;
          controller.attach({ conversationId: currentId, provider });
          return true;
        }} />
        {/* "Working" heartbeat — the one animation of a live run, shown while
            the run is in progress. Covers the gap where the model is
            generating the next turn (esp. providers that don't stream token
            deltas, so there's no typing caret): without this the agent looks
            stuck. Hidden while the turn is tool work — the fold line above
            reads "Working" with the clock, and this row would say it twice
            under it — when a placeholder/caret is already animating, the
            thinking header carries its own clock, or we're waiting on the
            user (diff / permission / question). */}
        {(() => {
          // The exchange's tail, not the array's: turns typed ahead park below
          // it and say nothing about whether the run is alive.
          const last = msgs[lastExchangeIndex];
          // Tool work in flight or just settled: the run's fold line carries
          // "Working" and the clock (`ToolRunRow`), never a row under it.
          const tailInRun = last?.role === "tool" || (last?.role === "assistant" && !!last.toolCalls?.length && !last.content);
          const tailPlaceholder = last?.role === "assistant" && !last.content && !last.thinking && !last.toolCalls;
          const tailStreamingText = last?.role === "assistant" && !!last.content;
          // A reasoning-only tail already wears its own shimmer + timer in the
          // thinking header; a second heartbeat under it would say it twice.
          const tailThinking = last?.role === "assistant" && !last.content && !!last.thinking;
          // A running user bubble already carries its own activity hint, so the
          // heartbeat under it is just noise.
          const tailQueuedUser = last?.role === "user" && !!last.queueState;
          const showWorking =
            (streaming || terminalTurn !== null) && !pendingDiff && !pendingPermission && !pendingQuestion &&
            !tailInRun && !tailPlaceholder && !tailStreamingText && !tailThinking && !tailQueuedUser;
          if (!showWorking || transcriptEnd < msgs.length) return null;
          if (!streaming) return <WorkingRow label={terminalTurn === "waiting" ? "Waiting for you in the terminal" : "Working in the terminal"} />;
          // The timer counts from the turn's own start, so it survives the
          // row unmounting while a tool runs and remounting after. A reply a
          // worker's report or a finished shell opened has no user message:
          // it starts at that row, not at the prompt that dispatched it.
          let turnStartedAt: number | undefined;
          for (let i = lastExchangeIndex; i >= 0; i--) {
            const m = msgs[i];
            if (m.role === "user" || (m.role === "system" && (m.workerReport || m.observer || m.remoteQuestions))) { turnStartedAt = m.ts; break; }
          }
          // Straight under the row that woke it, the heartbeat says why.
          const label = last?.role === "system" && last.workerReport ? "Reading the report" : last?.role === "system" && last.observer ? "Reading the output" : "Working";
          return <WorkingRow label={label} since={turnStartedAt} />;
        })()}
        {waitingInbox.length > 0 && (
          <div className="ai-msg-in" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 4, margin: "8px 0" }}>
            <PendingInboxRow pending={waitingInbox} titles={peerIndex} />
          </div>
        )}
        {serverStarting && (
          <div
            className="ai-msg-in"
            style={{
              display: "flex",
              justifyContent: "center",
              margin: msgs.length === 0 ? 0 : "12px 0",
              width: "100%",
              textAlign: msgs.length === 0 ? "center" : undefined,
            }}
          >
            <LocalServerStartingRow providerLabel={providerName(provider)} centered={msgs.length === 0} />
          </div>
        )}
        {(compacting || compactError) && (
          <div className="ai-msg-in" style={{ margin: "6px 0" }}>
            <CompactionRow status="running" error={compactError} source="manual" />
          </div>
        )}
        {missionReceipt && <MissionGateReviews key={missionReceipt.missionId} workspaceRoot={workspaceRoot} missionId={missionReceipt.missionId} />}
        {pendingDiff && (
          <div style={{ margin: "2px 0 4px 32px" }}>
            <InlineDiffReview
              edit={{
                path: pendingDiff.path,
                oldContent: pendingDiff.oldContent,
                newContent: pendingDiff.newContent,
                isCreate: pendingDiff.isCreate,
                reason: pendingDiff.reason,
              }}
              onApply={handleDiffApply}
              onApplyAll={onRequireDiffReviewChange ? handleDiffApplyAll : undefined}
              onReject={handleDiffReject}
              onRequestChanges={handleDiffRequestChanges}
              onOpenChanges={!remoteMachine && onOpenDiff ? () => onOpenDiff({
                path: pendingDiff.path,
                oldContent: pendingDiff.oldContent,
                newContent: pendingDiff.newContent,
                isCreate: pendingDiff.isCreate,
              }) : undefined}
            />
          </div>
        )}
          </>
        )}
        </div>

        {/* Jump-to-latest — a static chevron anchored to the visible
            bottom of the panel (sibling of the scroll div, inside the
            position:relative wrapper). This is the standard chat-app
            pattern: a small icon pinned to the viewport bottom that
            only appears when the user is scrolled up, regardless of
            where they are in the scroll content.

            Crucially this is OUTSIDE the scroll container — a position
            absolute chevron inside the scrollable area would scroll
            along with the content and end up sitting in the middle of
            a long conversation when the user scrolls up. Anchoring
            here means it always sits at the bottom of the visible
            viewport, even mid-scroll. */}
        {!delegateSession && !stickToBottom && msgs.length > 0 && (
          <span
            role="button"
            tabIndex={0}
            onClick={forceStickToBottom}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                forceStickToBottom();
              }
            }}
            title="Jump to latest message"
            aria-label="Jump to latest message"
            style={{
              position: "absolute",
              // The conversation column is centred in the space left of the
              // island (see `focusGutterLeft`), so the chevron centres on
              // that column, not on the whole canvas.
              left: `calc((100% - ${focusInset}px) / 2)`,
              bottom: todoDockHeight + 8,
              transform: "translateX(-50%)",
              zIndex: 7,
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: 4,
              borderRadius: 6,
              color: streaming ? "var(--accent-strong)" : "var(--fg-subtle)",
              cursor: "default",
              opacity: 0.7,
              transition: "opacity var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out), bottom var(--motion-med) var(--ease-out), left 420ms cubic-bezier(0.32, 0.72, 0, 1)",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.opacity = "1";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.opacity = "0.7";
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 5v14" />
              <path d="m6 13 6 6 6-6" />
            </svg>
          </span>
        )}
        {variant !== "focus" && (
          <TodoStrip
            workspaceRoot={workspaceRoot}
            conversationId={currentId}
            goal={msgs.find((m) => m.role === "user")?.content.trim() || undefined}
            running={streaming}
            variant="dock"
            onDockHeightChange={setTodoDockHeight}
            onPresenceChange={setPlanSlot}
          />
        )}
      </div>

      {/* The side column. Focus keeps its windows here — the plan, under
          it the run's result, and under that a question the run is parked
          on — one absolutely positioned column so they stack with a gap
          instead of each measuring the other's height. It is a child of the
          panel rather than of the canvas, so it runs the whole side: the
          canvas ends above the composer, and a column that stopped there cut
          an open card off mid-content against that seam. The composer is
          already inset by `focusGutterRight` for this width, so the side
          below the canvas is the column's to use.
          Everywhere else the plan docks over the composer and this column
          does not exist. */}
      {variant === "focus" && (
        <div
          className="klide-island-column"
          style={{
            position: "absolute",
            top: 16,
            right: 18,
            zIndex: 6,
            width: `min(${column.width}px, calc(100% - 36px))`,
            display: "flex",
            flexDirection: "column",
            gap: 10,
            // A short window cannot fit a long plan, a result and a question
            // at once, and the question is the one that must stay reachable
            // — it holds the run. So the column spans the side and scrolls
            // inside it: a wheel over any card bubbles to this scroller even
            // though the column itself takes no hits. The height is definite
            // rather than a cap, so a card that opens (the result) can claim
            // the space the others are not using instead of standing as a
            // block of its own; the others keep their natural size, since a
            // flex item does not shrink below its content.
            bottom: 16,
            overflowY: "auto",
            overscrollBehavior: "contain",
            // The column is only geometry; each card takes its own clicks
            // back so the conversation stays reachable around them.
            pointerEvents: "none",
          }}
        >
          {/* Open, the column heads with one control: close. Closed, the corner
              is marks — the plan's own reopen pill and, beside it, the result's
              — the way the plan has always folded. So the main view carries
              icons rather than a panel, and either icon opens the panel. */}
          {/* The close control keeps its place at the head of the column and
              slides in and out of it, rather than appearing and vanishing: the
              cards below it move by the height of one row either way, and a
              row that pops takes the whole stack with it. Its slot stays
              mounted so both directions animate (tokens.css owns the curve and
              the reduced-motion guard). */}
          <div className="klide-island-head">
            {canPreview && <PreviewMark shown={previewMark} onOpen={() => openDesign(true)} />}
            <div className="klide-island-close-slot" data-shown={column.showClose ? "1" : undefined}>
              <button
                tabIndex={column.showClose ? undefined : -1}
                aria-hidden={column.showClose ? undefined : true}
                type="button"
                onClick={() => setSidePanelHidden(true)}
                aria-label="Close the side panel"
                title="Close the side panel"
                style={{
                  pointerEvents: "auto",
                  width: 24,
                  height: 24,
                  display: "grid",
                  placeItems: "center",
                  padding: 0,
                  border: "none",
                  borderRadius: "var(--radius-sm)",
                  background: "transparent",
                  color: "var(--fg-dim)",
                  cursor: "default",
                  transition: "color var(--motion-fast) var(--ease-out), background var(--motion-fast) var(--ease-out)",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.color = "var(--fg-strong)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.color = "var(--fg-dim)"; e.currentTarget.style.background = "transparent"; }}
              >
                <CloseIcon size={14} />
              </button>
            </div>
          </div>
          {(
          <TodoStrip
            workspaceRoot={workspaceRoot}
            conversationId={currentId}
            goal={msgs.find((m) => m.role === "user")?.content.trim() || undefined}
            running={streaming}
            variant="island"
            folded={column.planFolded}
            onUnfold={openSidePanel}
            onDockHeightChange={setTodoDockHeight}
            onPresenceChange={setPlanSlot}
          />
          )}
          {missionPresent && <div style={{ pointerEvents: "auto", flexShrink: 0, alignSelf: column.planFolded ? "flex-end" : "stretch" }}>
            {column.planFolded
              ? <button type="button" className="github-observer-mark" aria-label="Show Mission" title="Mission" onClick={openSidePanel}><MissionWorkflowIcon size={22} /></button>
              : <MissionLibrary workspaceRoot={workspaceRoot ?? null} coordinatorRunId={currentId} onOpenRun={onOpenRunInMissionControl} />}
          </div>}
          {/* The result lives in the corner whether the column is open or
              folded — "a document or review should stay in icons" — and its
              own resting state is that icon. The card draws that mark itself
              when the column is folded; a second pill here drew the same
              result twice. */}
          <div ref={setObserverSidebarTarget} className="github-observer-sidebar-slot" />
          {latestCompletion && (
            <CompletionCard
              variant="island"
              onOpenDesign={workspaceRoot ? openDesign : undefined}
              folded={column.planFolded}
              onUnfold={openSidePanel}
              completion={latestCompletion}
              disabled={streaming}
              onReview={!remoteMachine && onReviewChanges ? (path) => onReviewChanges({ runId: latestCompletion.runId, title: "Run changes", path }) : undefined}
              onOpenArtifact={!remoteMachine && onOpenArtifact ? (path) => onOpenArtifact({ runId: latestCompletion.runId, path, documents: documentSet(latestCompletion) }) : undefined}
              onPreviewArtifact={remoteMachine ? undefined : onPreviewArtifact}
              loadChanges={listCheckpoints}
              revert={completionRevert(latestCompletion)}
              checkpointsVersion={checkpointsVersion}
            />
          )}
          {latestVisuals && (
            <VisualIsland
              visuals={latestVisuals.visuals}
              sourceKey={latestVisuals.sourceKey}
              folded={column.planFolded}
              onUnfold={openSidePanel}
            />
          )}
        </div>
      )}

      {(!delegateSession || pendingInbox.some((e) => e.deliveryState === "queued")) && (
      <div style={{ padding: variant === "focus" ? `0 ${focusGutterRight} 16px ${focusGutterLeft}` : "0 10px 10px", transition: "padding 420ms cubic-bezier(0.32, 0.72, 0, 1)" }}>
        {/* Another agent's words wait here for the user before this
            conversation may read them — the same card as a shell command,
            answered into the journal. While the run itself is paused on one
            of them, that card comes from the harness instead. A Delegate
            session shows the same card: its CLI reads approved mail through
            Klide's MCP server (agent_wait), so approval needs no wake turn. */}
        {workspaceRoot && pendingInbox
          .filter((e) => e.deliveryState === "queued" && e.envelope.id !== pendingPermission?.envelopeId)
          .map(({ envelope: e }) => {
            const blocked = nativeRemoteMachine && remoteQuestionBlock(provider, e.kind);
            return (
              <InlineCommandReview
                key={e.id}
                kind="message"
                peer={peerName(e.from.type === "run" ? e.from.runId : "operator", peerIndex)}
                peerProvider={e.from.type === "run" ? peerIndex.get(e.from.runId)?.provider : undefined}
                command={e.body}
                detail={nativeRemoteMachine
                  ? blocked ?? remoteQuestionHint(provider, agentMode, launch.nativePermissionMode)
                  : delegateSession
                  ? `${e.kind}${GAP}read by this agent when it next calls agent_wait once approved`
                  : `${e.kind}${GAP}read by this conversation at its next turn once approved`}
                onReject={() => { void reviewEnvelope(workspaceRoot, currentId, e.id, false).catch((err) => notify(`Couldn't decline the message: ${errMessage(err)}`, { tone: "error" })); }}
                onApproveOnce={blocked ? undefined : () => {
                  if (e.toRunId !== currentId) {
                    notify("The conversation changed. Reopen the question to approve it.", { tone: "error" });
                    return;
                  }
                  const approved = nativeRemoteMachine
                    ? approveMachineQuestion(workspaceRoot, nativeRemoteMachine, e)
                    : reviewEnvelope(workspaceRoot, currentId, e.id, true);
                  void approved
                    .then(() => { if (!delegateSession) return wakeForInbox(); })
                    .catch((err) => notify(`Couldn't approve the message: ${errMessage(err)}`, { tone: "error" }));
                }}
              />
            );
          })}
        {pendingPermission && (
          <InlineCommandReview
            command={pendingPermission.command}
            kind={pendingPermission.kind}
            detail={pendingPermission.reason}
            externalPaths={pendingPermission.externalPaths}
            interpreter={pendingPermission.interpreter}
            onReject={rejectCommand}
            onApproveOnce={() => approveCommand("once")}
            peer={pendingPermission.peer}
            peerProvider={pendingPermission.peerProvider}
            worker={pendingPermission.worker}
            connector={pendingPermission.connector}
            onApproveForRun={pendingPermission.kind === "worker" || pendingPermission.kind === "hooks" ? undefined : () => approveCommand("run")}
            onApproveForProject={pendingPermission.kind === "message" || pendingPermission.kind === "worker" || pendingPermission.kind === "hooks" ? undefined : () => approveCommand("project")}
            pattern={pendingPermission.suggestedPattern}
            onApprovePattern={(pattern) => approveCommand("project", pattern)}
            onFullAuto={pendingPermission.kind === "worker" ? dispatchFullAuto : undefined}
            hotkeys
          />
        )}
        {/* The question waits above the composer on every surface, in the
            reading column — Focus included: the one card that holds the run
            belongs where the reader already is, not in the side column. */}
        {pendingQuestion && (
          <QuestionCard
            question={pendingQuestion.question}
            choices={pendingQuestion.choices}
            answer={questionAnswer}
            onAnswerChange={setQuestionAnswer}
            onSubmit={() => void submitQuestion()}
            onChoose={(picked) => void submitQuestion(picked)}
            onSkip={skipQuestion}
          />
        )}
        {/* The Delegate's own sub-agents of this turn wait here, not in the
            conversation: a fan-out of explorers is what the answer is waiting
            on, and as cards it pushed the answer off the screen. Keyed by
            them so a new turn's tray opens fresh. */}
        {missionReceipt && <MissionWorkerTray key={missionReceipt.missionId} workspaceRoot={workspaceRoot} missionId={missionReceipt.missionId} />}
        {/* A Delegate's background GitHub watch: the GitHub card Kit's
            observers get, right above the composer while the turn is in hand. */}
        <DelegateGithubWatches msgs={msgs} cwd={workspaceRoot} live={streaming} />
        {turnSubagentRows.length > 0 && (
          <SubagentTray key={turnSubagentRows[0].id} subagents={turnSubagentRows} />
        )}
        {/* The run's changed-files outcome lives in the final answer's
            MessageActions row (revert slot) — no standalone strip here. */}
        {/* The one composer surface (tokens.css) — the same box as Focus's
            start stage, so starting a conversation never swaps it for another. */}
        <div className="klide-composer-surface" data-focused={composerFocused}>
          {slash !== null && (
            <SlashMenu matches={slashMatches} activeIdx={slashIdx} onHover={setSlashIdx} onAccept={acceptSlash} ledes={ledes} />
          )}
          {mention !== null && (
            <MentionMenu subagents={subagentMatches} files={mentionMatches} activeIdx={mentionIdx} onHover={setMentionIdx} onAccept={acceptMentionAt} />
          )}
          <div style={{ overflow: "hidden", borderRadius: "var(--radius-xl)" }}>
          <input
            ref={filePickerRef}
            type="file"
            multiple
            accept={ATTACH_ACCEPT}
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = ""; // picking the same file twice still fires
              if (files.length) void addFiles(files);
            }}
          />
          <AttachmentTray
            attachments={pendingAttachments}
            onRemove={(i) => setPendingAttachments((prev) => prev.filter((_, j) => j !== i))}
            onOpenPhoto={(dataUri) => setLightboxImage(dataUri)}
            eyes={modelSupportsVision ? null : eyes}
          />
          {!delegateSession && <EditorContextRow root={workspaceRoot} staged={pendingAttachments} />}
          <div style={{ position: "relative" }}>
          {skillToken && (
            <SkillTokenLede
              token={skillToken}
              textarea={taEl}
              onRemove={() => handleComposerChange(draftBody, 0)}
              onWidth={setLedeIndent}
            />
          )}
          {highlighted && <ComposerHighlight textarea={taEl} spans={bodySpans} />}
          <textarea ref={(el) => { taRef.current = el; setTaEl(el); }} className="klide-composer-textarea" value={draftBody}
            onChange={(e) => handleComposerChange(joinSkillToken(skillToken, e.target.value), skillTokenCaret(skillToken, e.target.selectionStart ?? 0))}
            onKeyDown={(e) => {
              // Backspace at the head of the line removes the skill, not a
              // character: the lede stands where the command was, so that is
              // where deleting it belongs. The text you typed stays.
              if (skillToken && e.key === "Backspace" && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) {
                e.preventDefault();
                handleComposerChange(draftBody, 0);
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
                if (action === "next") { e.preventDefault(); setMentionIdx((i) => (i + 1) % mentionTotal); return; }
                if (action === "prev") { e.preventDefault(); setMentionIdx((i) => (i - 1 + mentionTotal) % mentionTotal); return; }
                if (action === "accept") { e.preventDefault(); acceptMentionAt(mentionIdx); return; }
                if (e.key === "Escape") { e.preventDefault(); setMention(null); return; }
              }
              if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
                const ta = e.currentTarget;
                const move = navigatePromptHistory({
                  direction: e.key === "ArrowUp" ? "older" : "newer",
                  entries: promptHistory,
                  index: historyIndexRef.current,
                  value: input,
                  selectionStart: skillTokenCaret(skillToken, ta.selectionStart ?? 0),
                  selectionEnd: skillTokenCaret(skillToken, ta.selectionEnd ?? 0),
                  draft: historyDraftRef.current,
                });
                // A null move is ordinary caret movement — the textarea keeps it.
                if (move) {
                  e.preventDefault();
                  if (move.stash) historyDraftRef.current = input;
                  historyIndexRef.current = move.index;
                  setInput(move.text);
                  setMention(null); setSlash(null);
                  // After the value lands, park the caret at the end so the
                  // recalled prompt is ready to edit or send.
                  requestAnimationFrame(() => {
                    const el = taRef.current;
                    if (el) el.setSelectionRange(el.value.length, el.value.length);
                  });
                  return;
                }
              }
              // While the run waits on a command and nothing is typed, the
              // composer's ⏎ is the approval and esc the denial — the card
              // sits right above it and the user shouldn't have to leave the
              // field. Typed text keeps ⏎ for queueing the message.
              if (pendingPermission && input.trim() === "") {
                if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); approveCommand("once"); return; }
                if (e.key === "Escape") { e.preventDefault(); rejectCommand(); return; }
              }
              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
              else if (e.key === "Tab" && !delegateSession) { e.preventDefault(); toggleMode(); }
              else if (e.key === "Escape" && (streaming || serverStarting)) { e.preventDefault(); stopCurrentStream(); }
            }}
            onFocus={() => { setComposerFocused(true); }}
            onBlur={() => { setComposerFocused(false); setMention(null); setSlash(null); }}
            onPaste={onComposerPaste}
            onDrop={onComposerDrop}
            onDragOver={(e) => { if (canAttachFiles && Array.from(e.dataTransfer?.items ?? []).some((i) => i.kind === "file")) e.preventDefault(); }}
            placeholder={serverStarting ? `Starting ${providerName(provider)}...` : terminalTurn === "running" ? "Working in the terminal — your turn when it finishes…" : pendingPermission ? "↵ runs the command, Esc denies it — or queue a message…" : backgroundWait ? `Queue a message — it sends when ${backgroundWait.on} finishes…` : streaming ? "Queue another message…" : sideQuestionParent ? "Ask on the side…" : sidePanelOpen ? "Ask anything…" : canAttachFiles ? "Ask anything, @ to attach a file, drop a photo or document…" : "Ask anything, @ to attach a file…"}
            rows={1}
            data-ai-composer
            style={{ width: "100%", minHeight: 40, maxHeight: "max(168px, 40vh)", resize: "none", background: "transparent", border: "none", color: highlighted ? "transparent" : "var(--fg-strong)", caretColor: "var(--fg-strong)", position: "relative", font: "inherit", fontSize: 14, lineHeight: 1.58, padding: "12px 14px 8px", outline: "none", display: "block", textIndent: skillToken ? ledeIndent : undefined }}
          />
          </div>
          <div className="klide-composer-foot" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: width < 360 ? 4 : 6, padding: "6px 8px", borderTop: "var(--hairline-soft)", flexWrap: "nowrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: variant === "focus" ? 1 : width < 360 ? 4 : 6, minWidth: 0, flex: "0 0 auto", flexWrap: "nowrap", overflow: "hidden" }}>
              {delegateSession ? (
                // A live CLI session owns its own mode and context, so the
                // composer names who is listening instead of offering controls
                // that would not reach it. (Never in Focus: `delegateSession`
                // is false there, and the full control row applies.)
                <div title={`Speaking to ${providerName(provider)} delegate`} style={{ height: 24, display: "inline-flex", alignItems: "center", gap: 6, padding: "0 4px", color: "var(--fg-subtle)", fontSize: 11, fontWeight: 500, flexShrink: 0 }}>
                  <ProviderLogo id={provider} size={13} /><span>{providerName(provider)}</span>
                </div>
              ) : (
                <div style={{ position: "relative", flexShrink: 0 }}>
                  <button ref={modeTriggerRef} type="button" onClick={() => { if (modeOpen) closeModeMenu(); else openModeMenu(); }}
                    title="Add context, choose mode"
                    aria-haspopup="menu" aria-expanded={modeOpen} aria-label="Add context and choose mode"
                    style={{ display: "grid", placeItems: "center", height: 26, width: 26, flexShrink: 0, padding: 0, border: "none", background: "transparent", color: modeOpen ? "var(--fg-strong)" : "var(--fg-subtle)", cursor: "default", transform: modeOpen ? "rotate(45deg)" : "none", transition: "color var(--motion-fast) var(--ease-out), transform var(--motion-med) var(--ease-out)" }}
                    onMouseEnter={(e) => { e.currentTarget.style.color = "var(--fg-strong)"; }}
                    onMouseLeave={(e) => { if (!modeOpen) e.currentTarget.style.color = "var(--fg-subtle)"; }}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
                  </button>
                  {modeOpen && modeMenuPos && createPortal(
                    <div ref={modeMenuRef} role="menu" aria-label="Add context and mode" className="popover-enter" style={{ position: "fixed", left: modeMenuPos.left, bottom: modeMenuPos.bottom, width: 238, maxHeight: `calc(100vh - ${modeMenuPos.bottom + 8}px)`, overflowY: "auto", padding: 5, borderRadius: "var(--radius-md)", border: "var(--hairline)", background: "var(--bg-float)", boxShadow: "0 18px 44px rgba(0, 0, 0, 0.28)", zIndex: Z.popover }}>
                      <button type="button" role="menuitem" onClick={addFileMention} title="Add a file to the conversation context"
                        style={{ width: "100%", display: "flex", alignItems: "center", height: 32, padding: "0 10px", border: "none", borderRadius: "var(--radius-sm)", background: "transparent", color: "var(--fg)", font: "inherit", fontSize: 13, cursor: "default" }}
                        onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; }}
                        onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}>
                        <span style={{ flex: 1, textAlign: "left" }}>Add file</span>
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--fg-dim)" }}>@</span>
                      </button>
                      {/* `@` reaches workspace files by path; this reaches a
                          photo or document from anywhere on disk. */}
                      <button type="button" role="menuitem" disabled={!canAttachFiles}
                        onClick={() => { closeModeMenu(); filePickerRef.current?.click(); }}
                        title={canAttachFiles ? photoGate.menuTitle : "A live terminal session takes text only"}
                        style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, height: 32, padding: "0 10px", border: "none", borderRadius: "var(--radius-sm)", background: "transparent", color: canAttachFiles ? "var(--fg)" : "var(--fg-dim)", font: "inherit", fontSize: 13, cursor: "default" }}
                        onMouseEnter={(e) => { if (canAttachFiles) e.currentTarget.style.background = "var(--bg-hover)"; }}
                        onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}>
                        <span style={{ flex: 1, textAlign: "left" }}>{photoGate.menuLabel}</span>
                        <AttachIcon size={14} />
                      </button>
                      <ConnectorsMenu onNavigate={closeModeMenu} />
                      <div style={{ height: 0, borderTop: "var(--hairline-soft)", margin: "4px 8px" }} />
                      <ArtifactOutputRows value={artifactOutput} disabled={goalDisabled} onChange={(value) => { setArtifactOutput(value); if (value) selectMode("goal", false); }} />
                      {MODE_CHOICES.map((rung) => {
                        const disabled = rung.mode === "goal" && goalDisabled;
                        // Chat has no row: a tool-less model that collapsed
                        // Work to it still shows Work as the pick, greyed.
                        const active = rung.mode === effectiveMode || (effectiveMode === "chat" && rung.mode === agentMode);
                        return (
                          <button key={rung.mode} type="button" role="menuitemradio" aria-checked={active} disabled={disabled}
                            onClick={() => { if (!disabled) selectMode(rung.mode); }}
                            title={disabled ? sideQuestionParent ? "Side questions are read-only." : `${model} cannot use edit tools.` : streaming ? `${rung.description}, from your next message` : rung.description}
                            style={{ width: "100%", display: "flex", alignItems: "center", height: 32, padding: "0 10px", border: "none", borderRadius: "var(--radius-sm)", background: "transparent", font: "inherit", fontSize: 13, cursor: "default" }}
                            onMouseEnter={(e) => { if (!disabled) e.currentTarget.style.background = "var(--bg-hover)"; }}
                            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}>
                            <span style={{ flex: 1, textAlign: "left", color: disabled ? "var(--fg-dim)" : active ? "var(--fg-strong)" : "var(--fg-subtle)", fontWeight: active ? 500 : 400, whiteSpace: "nowrap" }}>{rung.label}</span>
                            {active && <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}><path d="M20 6 9 17l-5-5" /></svg>}
                          </button>
                        );
                      })}
                      <div style={{ height: 0, borderTop: "var(--hairline-soft)", margin: "4px 8px" }} />
                      <button type="button" role="menuitem" onClick={openCommandsMenu} title="Browse slash commands"
                        style={{ width: "100%", display: "flex", alignItems: "center", height: 32, padding: "0 10px", border: "none", borderRadius: "var(--radius-sm)", background: "transparent", color: "var(--fg)", font: "inherit", fontSize: 13, cursor: "default" }}
                        onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; }}
                        onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}>
                        <span style={{ flex: 1, textAlign: "left" }}>Commands</span>
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--fg-dim)" }}>/</span>
                      </button>
                    </div>,
                    document.body
                  )}
                </div>
              )}
              {isDelegateId(provider) && !delegateSession && (
                <NativePermissionSelector provider={provider} value={selectedNativePermission} disabled={streaming || serverStarting} compact
                  onChange={mode => {
                    setNativePermissions(previous => ({ ...previous, [provider]: mode ?? "" }));
                    // Native review/ask modes must not inherit a previous KLIDE
                    // Full auto command grant through the permission relay.
                    onAutoApproveCommandsChange?.(false);
                  }} />
              )}
              {/* Permissions sit between add-context and the agent picker. */}
              {variant === "focus" ? (
                <div className="klide-focus-provider-control">
                  {providerControl}
                </div>
              ) : null}
            </div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: width < 360 ? 1 : 2, flex: "1 1 auto", minWidth: 0 }}>
              {/* Auto has nothing to pick: the model is Rust's to choose, and
                  the turn's meta line names it once the run starts. */}
              {!isAutoProvider(provider) && (
                <ModelPicker
                  provider={provider}
                  model={model}
                  availableModels={availableModels}
                  disabled={streaming}
                  onChange={changeModel}
                />
              )}
              {(!vibeThinking || modelReflectionLevels.length > 1) && (
                <div className="klide-composer-effort" style={{ position: "relative", flexShrink: 0 }}>
                  <button
                    ref={reflectionTriggerRef}
                    type="button"
                    disabled={streaming || !modelSupportsReflection}
                    onClick={() => {
                      if (streaming || !modelSupportsReflection) return;
                      if (reflectionOpen) closeReflectionMenu();
                      else openReflectionMenu();
                    }}
                    aria-haspopup="menu"
                    aria-expanded={reflectionOpen}
                    aria-label={`${vibeThinking ? "Thinking" : "Reflection"}: ${activeReflection.label}`}
                    title={vibeThinking ? `Thinking: ${activeReflection.label}` : modelSupportsReflection ? "Choose reflection level for this model" : "This model doesn't support reasoning effort"}
                    style={{
	                      display: "flex",
	                      alignItems: "center",
	                      justifyContent: "center",
	                      height: 24,
	                      width: vibeThinking ? "auto" : width < 360 ? 28 : 32,
	                      padding: vibeThinking ? "0 6px" : 0,
                      gap: vibeThinking ? 4 : 0,
                      whiteSpace: "nowrap",
	                      borderRadius: 999,
	                      border: "var(--line-w) solid transparent",
	                      background: reflectionOpen ? "var(--bg-hover)" : "transparent",
	                      boxShadow: "none",
                      color: !modelSupportsReflection ? "var(--fg-dim)" : reflectionOpen ? "var(--fg-strong)" : "var(--fg-subtle)",
                      fontSize: 11,
                      fontWeight: 500,
                      letterSpacing: 0,
                      cursor: "default",
	                      transition: "background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out)",
                    }}
                    onMouseEnter={(e) => { if (!streaming && modelSupportsReflection) e.currentTarget.style.color = "var(--fg-strong)"; }}
                    onMouseLeave={(e) => { e.currentTarget.style.color = !modelSupportsReflection ? "var(--fg-dim)" : reflectionOpen ? "var(--fg-strong)" : "var(--fg-subtle)"; }}
                  >
	                    <span style={{ opacity: modelSupportsReflection ? 1 : 0.4, display: "inline-flex" }}>{vibeThinking ? <VibeThinkingIcon size={16} /> : <ReflectionBars level={activeReflection.level} />}</span>
                    {vibeThinking && (
                      <>
                        <span>{activeReflection.label}</span>
                        <svg width="8" height="8" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="m4 6 4 4 4-4" />
                        </svg>
                      </>
                    )}
	                  </button>
                  {reflectionOpen && reflectionMenuPos && createPortal(
	                    <div ref={reflectionMenuRef} role="menu" aria-label={vibeThinking ? "Thinking" : "Reflection level"} className={vibeThinking ? "popover-enter klide-vibe-thinking-menu" : "popover-enter"} style={{ position: "fixed", left: reflectionMenuPos.left, bottom: reflectionMenuPos.bottom, width: 166, padding: 4, borderRadius: "var(--radius-md)", border: "var(--line-w) solid var(--border-strong)", background: "var(--bg-float)", boxShadow: "0 10px 26px rgba(38, 38, 32, 0.14)", zIndex: Z.popover + 5 }}>
                      {reflectionOptions.map((option) => {
                        const active = option.value === displayedReflectionLevel;
                        return (
                          <button
                            key={option.value ?? "auto"}
                            type="button"
                            role="menuitemradio"
                            aria-checked={active}
	                            onClick={() => selectReflectionLevel(option.value)}
		                            style={{ width: "100%", minHeight: 30, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "4px 7px", border: "none", borderRadius: "var(--radius-sm)", background: active ? "var(--bg-hover)" : "transparent", color: active ? "var(--fg-strong)" : "var(--fg-subtle)", font: "inherit", textAlign: "left", cursor: "default" }}
		                          >
		                            <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
	                              {!vibeThinking && <ReflectionBars level={option.level} size="menu" />}
	                              <span style={{ display: "grid", gap: 1, minWidth: 0 }}>
	                              <span style={{ fontSize: 12, fontWeight: vibeThinking && active ? 600 : 500 }}>{option.label}</span>
	                              {option.value === undefined && (
	                                <span style={{ fontSize: 11, color: "var(--fg-dim)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{option.desc}</span>
	                              )}
	                              </span>
	                            </span>
                            {vibeThinking ? <span className="klide-vibe-thinking-radio" aria-hidden="true" /> : active && <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}><path d="M20 6 9 17l-5-5" /></svg>}
                          </button>
                        );
                      })}
                    </div>,
                    document.body
                  )}
                </div>
              )}
              <button ref={contextTriggerRef} type="button" aria-haspopup="dialog" aria-expanded={contextHover} aria-controls={contextHover ? contextPanelId : undefined} aria-label={`Context window usage ${Math.round(contextRatio * 100)} percent${compactOffered ? ", can be compacted" : ""}`}
                style={{ width: 28, height: 28, flexShrink: 0, display: "grid", placeItems: "center", borderRadius: "50%", background: contextHover ? "var(--bg-hover)" : "transparent", color: contextTone, cursor: "default", position: "relative", zIndex: 2, transition: "background var(--motion-fast) var(--ease-out), color var(--motion-med) var(--ease-out)" }}
                onMouseEnter={(e) => { holdContextPanel(); openContextTooltip(); e.currentTarget.style.background = "var(--bg-hover)"; }}
                onMouseLeave={(e) => { releaseContextPanel(); e.currentTarget.style.background = "transparent"; }}
                onFocus={(e) => { if (e.target === e.currentTarget) { holdContextPanel(); openContextTooltip(); } }}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Escape") { e.stopPropagation(); closeContextTooltip(); }
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    contextMenuRef.current?.querySelector<HTMLElement>('[tabindex="0"], button:not(:disabled)')?.focus();
                  }
                }}
                onBlur={releaseContextPanel}>
                {/* Compaction available: its mark sits inside the ring. */}
                {compactOffered && !compacting && (
                  <span aria-hidden="true" style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", color: "var(--fg-subtle)", pointerEvents: "none" }}>
                    <CompactIcon size={10} />
                  </span>
                )}
                <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
                  <circle cx="11" cy="11" r="7.5" fill="none" stroke="var(--border)" strokeWidth="1.6" />
                  <circle cx="11" cy="11" r="7.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" pathLength="100" strokeDasharray={`${Math.max(2, Math.round(contextRatio * 100))} 100`} transform="rotate(-90 11 11)" style={{ transition: "stroke-dasharray var(--motion-med) var(--ease-out), stroke var(--motion-med) var(--ease-out)" }} />
                </svg>
                {contextHover && contextTooltipPos && createPortal(
                  <div ref={contextMenuRef} id={contextPanelId} role="dialog" aria-label="Context window" className="popover-enter"
                    onFocusCapture={holdContextPanel}
                    onBlur={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget)) {
                        setContextFocusRow(null);
                        setContextDetail(null);
                        releaseContextPanel();
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        contextTriggerRef.current?.focus();
                        closeContextTooltip();
                        setContextFocusRow(null);
                        setContextDetail(null);
                      }
                    }}
                    // The pointer can cross from the ring into the panel and
                    // stay there (its Compact button); leaving it closes it.
                    onMouseEnter={holdContextPanel}
                    onMouseLeave={() => {
                      if (!contextMenuRef.current?.contains(document.activeElement)) {
                        setContextFocusRow(null);
                        setContextDetail(null);
                      }
                      releaseContextPanel();
                    }}
                    // A React child of the ring: keep its clicks from
                    // reaching the ring.
                    onClick={(e) => e.stopPropagation()}
                    onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); }}
                    style={{ position: "fixed", left: contextTooltipPos.left, bottom: contextTooltipPos.bottom, width: contextTooltipPos.width, maxWidth: "calc(100vw - 16px)", padding: contextTooltipPos.compact ? "10px 10px 9px" : "12px 12px 11px", borderRadius: "var(--radius-lg)", border: "var(--line-w) solid var(--border-strong)", background: "var(--bg-float)", boxShadow: "0 14px 38px rgba(38, 38, 32, 0.18)", color: "var(--fg)", textAlign: "left", cursor: "default", zIndex: Z.tooltip }}>
                    <div style={{ display: "flex", alignItems: contextTooltipPos.compact ? "start" : "baseline", justifyContent: "space-between", gap: 12, marginBottom: 9 }}>
                      <span style={{ color: "var(--fg-strong)", fontSize: 13, fontWeight: 600 }}>Context window</span>
                      <span style={{ color: "var(--fg-subtle)", fontSize: contextTooltipPos.compact ? 11.5 : 13, fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums", textAlign: "right", lineHeight: 1.25 }}><TweenedNumber value={contextUsed} format={formatContextTokens} /> / {formatContextTokens(effectiveContextLimit)} (<TweenedNumber value={contextRatio * 100} format={formatPercentWhole} />%)</span>
                    </div>
                    {maxOutputTokens !== null && <div style={{ color: "var(--fg-subtle)", fontSize: 11, marginBottom: 9 }}>Maximum completion: {formatContextTokens(maxOutputTokens)} tokens</div>}
                    <div style={{ height: 7, borderRadius: 999, background: "var(--bg-hover)", overflow: "hidden", marginBottom: 11, display: "flex", gap: 1 }}>
                      {contextBreakdownRows.filter((row) => row.id !== "free" && row.tokens > 0).map((row) => (
                        <div
                          key={row.id}
                          onMouseEnter={() => setContextFocusRow(row.id)}
                          onMouseLeave={() => setContextFocusRow(null)}
                          style={{
                            width: `${Math.max(1.4, (row.tokens / effectiveContextLimit) * 100)}%`,
                            maxWidth: `${Math.max(0, (row.tokens / effectiveContextLimit) * 100)}%`,
                            height: "100%",
                            background: row.color,
                            opacity: contextFocusRow && contextFocusRow !== row.id ? 0.25 : row.muted ? 0.7 : 1,
                            transition: "width var(--motion-slower) var(--ease-out), max-width var(--motion-slower) var(--ease-out), opacity var(--motion-fast) var(--ease-out)",
                          }}
                        />
                      ))}
                    </div>
                    <div style={{ display: "grid", gap: 7, color: "var(--fg-subtle)", fontSize: 12, lineHeight: 1.25 }}>
                      {contextBreakdownRows.map((row) => {
                        const pct = effectiveContextLimit > 0 ? (row.tokens / effectiveContextLimit) * 100 : 0;
                        const focused = contextFocusRow === row.id;
                        const dimmed = contextFocusRow !== null && !focused;
                        return (
                          <div key={row.id}
                            tabIndex={row.details && row.details.length > 1 ? 0 : undefined}
                            role={row.details && row.details.length > 1 ? "group" : undefined}
                            aria-label={row.details && row.details.length > 1 ? `${row.label} breakdown` : undefined}
                            aria-describedby={row.details && row.details.length > 1 ? `${contextPanelId}-${row.id}-details` : undefined}
                            onFocus={(e) => {
                              setContextFocusRow(row.id);
                              setContextDetail(row.details && row.details.length > 1 ? { id: row.id, top: e.currentTarget.offsetTop } : null);
                            }}
                            onBlur={() => { setContextFocusRow(null); setContextDetail(null); }}
                            onMouseEnter={(e) => {
                              setContextFocusRow(row.id);
                              setContextDetail(row.details && row.details.length > 1 ? { id: row.id, top: e.currentTarget.offsetTop } : null);
                            }}
                            onMouseLeave={(e) => {
                              if (document.activeElement !== e.currentTarget) {
                                setContextFocusRow(null);
                                setContextDetail(null);
                              }
                            }}
                            style={{ display: "grid", gridTemplateColumns: contextTooltipPos.compact ? "12px minmax(0, 1fr) 58px 42px" : "14px minmax(0, 1fr) 70px 54px", alignItems: "center", gap: contextTooltipPos.compact ? 6 : 8, opacity: dimmed ? 0.35 : row.muted ? 0.72 : 1, transition: "opacity var(--motion-fast) var(--ease-out)" }}>
                            {row.details && row.details.length > 1 && (
                              <span id={`${contextPanelId}-${row.id}-details`} className="visual-sr-only">
                                {row.details.map((d) => `${d.label}: ${Math.round(d.tokens).toLocaleString()} tokens`).join("; ")}
                              </span>
                            )}
                            <span style={{ width: 8, height: 8, borderRadius: 2, background: row.color, boxShadow: row.id === "free" ? "inset 0 0 0 var(--line-w) var(--border)" : undefined }} />
                            <span style={{ color: focused ? "var(--fg-strong)" : row.id === "free" ? "var(--fg-dim)" : "var(--fg)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{row.label}</span>
                            <span style={{ textAlign: "right", fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums", color: row.id === "free" ? "var(--fg-dim)" : "var(--fg-subtle)", fontSize: contextTooltipPos.compact ? 11 : 12 }}><TweenedNumber value={row.tokens} format={formatContextTokens} /></span>
                            <span style={{ textAlign: "right", fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums", color: row.id === "free" ? "var(--fg-dim)" : "var(--fg-subtle)" }}><TweenedNumber value={pct} format={formatPercentRow} />%</span>
                          </div>
                        );
                      })}
                    </div>
                    {(() => {
                      // What the hovered row is made of, beside the popover —
                      // on the right when the window has room, else the left.
                      const row = contextDetail && contextBreakdownRows.find((r) => r.id === contextDetail.id);
                      if (!contextDetail || !row?.details) return null;
                      const flyoutWidth = 216;
                      const onRight = contextTooltipPos.left + contextTooltipPos.width + 8 + flyoutWidth <= window.innerWidth - 8;
                      const pct = effectiveContextLimit > 0 ? (row.tokens / effectiveContextLimit) * 100 : 0;
                      return (
                        <ContextDetailFlyout key={row.id} top={contextDetail.top} onRight={onRight}>
                          <div style={{ display: "grid", gridTemplateColumns: "14px minmax(0, 1fr) auto auto", alignItems: "center", gap: 8 }}>
                            <span style={{ width: 10, height: 3, borderRadius: 2, background: row.color }} />
                            <span style={{ color: "var(--fg-strong)" }}>{row.label}</span>
                            <span style={{ fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums", color: "var(--fg-strong)" }}>{formatContextTokens(row.tokens)}</span>
                            <span style={{ fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums", color: "var(--fg-dim)" }}>{formatPercentRow(pct)}%</span>
                          </div>
                          {row.details.map((d) => (
                            <div key={d.label} style={{ display: "flex", justifyContent: "space-between", gap: 12, color: "var(--fg-subtle)" }}>
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{d.label}</span>
                              <span style={{ fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}>{formatContextTokens(d.tokens)}</span>
                            </div>
                          ))}
                        </ContextDetailFlyout>
                      );
                    })()}
                    <div style={{ height: 0, borderTop: "var(--hairline-soft)", margin: "10px 0 8px" }} />
                    <div style={{ display: "grid", gap: 4, color: "var(--fg-dim)", fontSize: 11, lineHeight: 1.35 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", gap: 10 }}>
                        <span>Prompt + draft</span>
                        <span style={{ fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}><TweenedNumber value={budget.promptUsed} format={formatWholeTokens} /></span>
                      </div>
                      <div>
                        {[
                          measuredPromptTokens !== null && !streaming ? "Measured" : "Estimated",
                          contextLimitNote,
                          effortBudget ? `${effortBudget.toLocaleString()} reply` : "",
                          modelSupportsReflection ? `reflection ${reflectionLevel ?? "auto"}` : "",
                        ].filter(Boolean).join(GAP)}
                      </div>
                    </div>
                    {/* Compact now — the notifications' pill, always here and
                        centred; quiet when there is nothing to fold. The Run
                        compacts by itself when it has to; this is the early fold. */}
                    <div style={{ display: "flex", justifyContent: "center", marginTop: 10 }}>
                      <button type="button" className="klide-pill-action" disabled={compacting || !canCompact}
                        onClick={() => { closeContextTooltip(); void compactConversation(); }}
                        title={canCompact ? "Fold the older turns into notes now; the newest stay" : "Nothing to compact yet"}
                        style={{ height: 26, padding: "0 11px", display: "inline-flex", alignItems: "center", gap: 6, borderRadius: 999, border: "none", color: canCompact || compacting ? "var(--fg-strong)" : "var(--fg-dim)", fontSize: 12, fontFamily: "var(--font-ui)", cursor: "default", opacity: compacting ? 0.7 : 1 }}
                        onPointerDown={(e) => { if (canCompact) e.currentTarget.style.transform = "scale(0.96)"; }}
                        onPointerUp={(e) => { e.currentTarget.style.transform = ""; }}
                        onPointerLeave={(e) => { e.currentTarget.style.transform = ""; }}>
                        <span className="klide-pill-action-icon" style={{ display: "inline-grid" }}><CompactIcon size={13} /></span>
                        {compacting ? "Compacting…" : "Compact"}
                      </button>
                    </div>
                  </div>,
                  document.body
                )}
              </button>
            {(streaming || serverStarting) && !sideQuestionDraft ? (
              <button onClick={stopCurrentStream} aria-label="Stop generation" title={serverStarting ? "Cancel (Esc)" : "Stop (Esc)"}
                style={{ width: 30, height: 30, flexShrink: 0, display: "grid", placeItems: "center", borderRadius: "50%", color: "var(--fg-strong)", background: "var(--bg-elevated)", border: "var(--hairline)", cursor: "default", transition: "background var(--motion-fast) var(--ease-out), border-color var(--motion-fast) var(--ease-out)" }}
                onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.borderColor = "var(--border-strong)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = "var(--bg-elevated)"; e.currentTarget.style.borderColor = "var(--border)"; }}>
                <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2" /></svg>
              </button>
            ) : (
              /* Race panels grow a hover flyout over the send button: "Send
                 to both" fans the composed text out to every racer via the
                 host. The wrapper span carries the hover so the pointer can
                 travel from button to flyout without a dead zone. */
              <span
                style={{ position: "relative", flexShrink: 0 }}
                onMouseEnter={() => { if (onSendToRace) setRaceSendHover(true); }}
                onMouseLeave={() => setRaceSendHover(false)}
              >
                {onSendToRace && raceSendHover && canSend && (
                  <span style={{ position: "absolute", bottom: 30, right: 0, paddingBottom: 6, zIndex: 30 }}>
                    <button
                      type="button"
                      onClick={() => {
                        const t = input.trim();
                        if (!t) return;
                        onSendToRace(t);
                        setInput("");
                        setRaceSendHover(false);
                      }}
                      title="Send this message to every racer in this race"
                      className="klide-enter-rise"
                      style={{ whiteSpace: "nowrap", fontSize: 11.5, fontFamily: "inherit", color: "var(--fg-strong)", background: "var(--bg-elevated)", border: "var(--line-w) solid var(--border-strong)", borderRadius: "var(--radius-sm)", padding: "4px 9px", cursor: "default", transition: "background var(--motion-fast) var(--ease-out)" }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = "var(--bg-elevated)"; }}
                    >
                      Send to both
                    </button>
                  </span>
                )}
                <button onClick={() => send()} disabled={!canSend} aria-label="Send message" title={serverStarting ? `Starting ${providerName(provider)}...` : "Send (Enter)"}
                  style={{ width: 30, height: 30, flexShrink: 0, display: "grid", placeItems: "center", borderRadius: "50%", color: canSend ? "var(--control-primary-fg)" : "var(--fg-dim)", background: canSend ? "var(--accent)" : "var(--bg-elevated)", border: canSend ? "none" : "var(--hairline)", cursor: "default", transition: "background var(--motion-med) var(--ease-out), color var(--motion-med) var(--ease-out), filter var(--motion-fast) var(--ease-out)" }}
                  onMouseEnter={(e) => { if (canSend) e.currentTarget.style.filter = "brightness(1.08)"; }}
                  onMouseLeave={(e) => (e.currentTarget.style.filter = "none")}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5" /><path d="M6 11l6-6 6 6" /></svg>
                </button>
              </span>
            )}
            </div>
          </div>
          </div>
        </div>
        <div className="klide-ai-conversation-status">
          <div className="klide-status-context">
            {worktreeName ? (
              <div
                className="klide-ai-worktree-label"
                title={`This panel runs in the git worktree "${worktreeName}" — its edits and commands stay on that branch, not the main checkout.`}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M6 9v6" /><path d="M18 6a9 9 0 0 1-9 9" /><circle cx="18" cy="6" r="3" /></svg>
                <span>worktree {worktreeName}</span>
              </div>
            ) : displayedBranch && !sideQuestionParent ? (
              <span
                className="klide-ai-local-branch"
                title={`Conversation branch: ${displayedBranch}`}
              >
                {displayedBranch}
              </span>
            ) : null}
            {/* The Goal policy's decider. The + menu picks the Mode; this note
                names the policy and a click cycles it (review → auto-accept →
                full auto → review). Review is the calm default and stays
                branch-label monochrome; the two silenced-gate rungs carry the
                accent so they never read as default. */}
            {effectiveMode === "goal" && !providerDelegatesWork && onRequireDiffReviewChange && (
              <button
                type="button"
                className={
                  goalPolicy.key === "review"
                    ? "klide-ai-mode-note klide-ai-mode-note--muted"
                    : "klide-ai-mode-note"
                }
                onClick={() => {
                  const next = nextGoalPolicy(goalPolicy.key);
                  onRequireDiffReviewChange(next.review);
                  onAutoApproveCommandsChange?.(next.commands);
                }}
                title={
                  goalPolicy.key === "review"
                    ? "Review: each edit pauses for your approval; commands ask too. Click: auto-accept edits."
                    : goalPolicy.key === "auto"
                      ? "Auto-accept: edits apply without a prompt (still checkpointed); commands still ask. Click: full auto."
                      : "Full auto: edits apply, shell commands and web fetches run without asking. Click: back to reviewing every edit."
                }
              >
                <span key={goalPolicy.key} className="klide-ai-mode-note-label">
                  {goalPolicy.label}
                </span>
              </button>
            )}
            {/* The output this turn will create stands after the Mode note. */}
            <ArtifactOutputSelection value={artifactOutput} onClear={() => setArtifactOutput(null)} />
            {/* Only while there is something to act on. The idle placeholder
                used to sit here disabled, permanently saying "Accept
                modification" — which read as a review-mode promise even in the
                auto rungs, not as the dormant action it was. */}
            {acceptanceMode && (
              <button
                type="button"
                className="klide-ai-accept-modification"
                onClick={() => {
                  void (
                    acceptanceMode === "pending-diff"
                      ? handleDiffApply()
                      : acceptThisRunChanges()
                  );
                }}
                disabled={reverting || acceptingChanges}
                title={
                  acceptanceMode === "pending-diff"
                    ? `Apply the proposed modification to ${pendingDiff?.path ?? "this file"}`
                    : `Keep ${revertableFiles} modified file${revertableFiles === 1 ? "" : "s"} and dismiss the rollback shortcut`
                }
              >
                {acceptingChanges ? "Accepting…" : "Accept modification"}
              </button>
            )}
          </div>
          {/* Recorded participants and direct CLI invocation evidence. */}
          <AgentActivity
            msgs={msgs}
            peers={coordinationPeers}
            index={peerIndex}
            selfId={currentId}
            selfTitle={peerIndex.get(currentId)?.title ?? deriveTitle(msgs)}
            workspaceRoot={workspaceRoot}
            provider={provider}
            model={model}
            active={streaming}
            onOpen={onOpenPeerConversation}
            onOpenRun={onOpenRunInMissionControl}
          />
          <div className="klide-status-destination">
            {(canMove || canBringBack) && workspaceRoot && (
              <MoveToMachine
                conversationId={currentId}
                workspaceRoot={workspaceRoot}
                provider={provider}
                model={model}
                current={canBringBack ? nativeRemoteMachine : null}
                pending={pendingMove?.id === currentId ? pendingMove.machineId : null}
                moving={moving}
                connectionError={remoteConnectionError}
                onOpenMachineSettings={() => { openSettingsSection("machines"); }}
                onMove={(machineId, choice) => {
                  setPendingMove(machineId ? { id: currentId, machineId, choice } : null);
                }}
              />
            )}
            {remoteMachine && <RemoteRunChanges key={currentId} machineId={remoteMachine} runId={nativeRemoteMachine ? currentId : undefined} connectionError={remoteConnectionError} showMachine={!canBringBack} />}
          </div>
        </div>
      </div>
      )}
    </aside>
    {btw?.parentId === currentId && <SideQuestionResize panelId={sidePanelId} open={btw.open} />}
    {btw?.parentId === currentId && <section id={sidePanelId} className={`klide-btw-pane${variant === "focus" ? " on-canvas" : ""}`} aria-label="Side question" inert={!btw.open} aria-hidden={!btw.open}
      onKeyDown={(e) => {
        // Esc leaves the side question once nothing inside it wants the key: a
        // live answer, a slash or @ menu (both prevent the default), or an open
        // popover, whose own listener sits on document and has yet to run.
        if (e.key !== "Escape" || e.defaultPrevented) return;
        if (!e.currentTarget.contains(e.target as Node) || e.currentTarget.querySelector('[aria-haspopup][aria-expanded="true"]')) return;
        e.preventDefault(); e.stopPropagation();
        closeSideQuestion();
      }}>
      <header className="klide-btw-heading">
        <span>Side question</span>
        <button type="button" aria-label="Close side question" title="Close (Esc)" onClick={closeSideQuestion}><CloseIcon size={14} /></button>
      </header>
      <AiPanel key={`btw-${currentId}`} panelId={`btw-${currentId}`} fill visible={btw.open} width={360}
        workspaceRoot={workspaceRoot} workspaceBranch={workspaceBranch}
        sideQuestion={{ parentId: currentId, getContext: () => msgsRef.current, onActivityChange: setBtwActivity }}
        initialProvider={btw.provider} provider={btw.provider} model={btw.model}
        onProviderChange={provider => setBtw(value => value && { ...value, provider })}
        onModelChange={model => setBtw(value => value && { ...value, model })}
        availableModels={btwModels} onAvailableModelsChange={setBtwModels}
        requireDiffReview stopAfterRejection={stopAfterRejection} skills={skills} harnessSettings={harnessSettings}
        projectContext={projectContext} apiKeyVersion={apiKeyVersion} variant="focus"
        followUpMessage={btw.question} onFollowUpConsumed={() => setBtw(value => value && { ...value, question: null })}
        onOpenSettingsSection={onOpenSettingsSection} onOpenPeerConversation={onOpenPeerConversation}
      />
    </section>}
    </div>
    </div>
  );
}

function buildHandoffSummary(
  msgs: Msg[],
  projectContext: ProjectContextSnapshot | null | undefined
): HandoffSummary {
  const contextItems = projectContext?.lens.slice(0, 8) ?? [];
  const files = msgs
    .filter((m): m is Extract<Msg, { role: "user" }> => m.role === "user")
    .flatMap((turn) => turn.attachments?.map((attachment) => attachment.path) ?? []);
  const tools = msgs
    .filter((m): m is Extract<Msg, { role: "tool" }> => m.role === "tool")
    .map((turn) => turn.toolName);
  return buildRunHandoff({
    messages: msgs.flatMap((m) =>
      (m.role === "user" || (m.role === "assistant" && !m.delegateConsole)) && m.content.trim()
        ? [{ role: m.role, text: m.content }]
        : []
    ),
    contextItems: contextItems.map((item) => ({
      label: item.label,
      path: item.path,
      detail: item.detail,
    })),
    files,
    tools,
    sourceLabel: "Klide",
  });
}
