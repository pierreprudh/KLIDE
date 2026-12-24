import type { ProviderId, RemovedMessage } from "../../agent/types";
import { isAutoProvider, isDelegateProvider, OPENROUTER_ROUTER } from "../../agent/providers";
import { carriedFrom } from "./carriedHistory";
import { isForeignModelFor, switchModelForProvider } from "./rememberedModel";
import type { Conversation, Msg } from "./types";
import {
  deriveTitle,
  latestRestorableConversationId,
  loadConversations,
  loadPanelSession,
  messagesForPersist,
  savePanelSession,
  type PanelSession,
} from "./storedConversations";
import { genId } from "./utils";

export type ConversationRunActivity = "thinking" | "waiting" | null;

/**
 * The complete live state of one AI-panel Conversation. Keeping these fields
 * together makes identity changes atomic: a resume or branch cannot adopt new
 * messages while accidentally retaining the previous Conversation's lineage
 * or Git metadata. The durable panel↔Conversation binding is part of that
 * atomicity: apply transitions through `applyConversationSessionTransition`,
 * which writes the binding for every identity-carrying transition — a caller
 * cannot adopt a new identity and forget to persist it.
 */
export type ConversationSession = {
  sideQuestionOf?: string;
  conversationId: string;
  messages: Msg[];
  /** Where the *next* turn goes. The picker edits this; it is the panel's
   *  dispatch target, not a claim about the messages already on screen. */
  provider: ProviderId;
  model: string;
  /** The latest dispatched Run's pair. This, not the unsent picker, is
   *  what the Stored conversation records, so moving the picker to another
   *  Provider cannot retroactively relabel a thread it never ran. Undefined
   *  until a Run stamps it (or a restore/resume carries one in). */
  originProvider?: ProviderId;
  originModel?: string | null;
  workspaceRoot: string | null;
  branch: string | null;
  worktree: string | null;
  /** The CLI session this thread continues, when it was carried in from one. */
  delegateSession: string | null;
  /** Imported history not yet delivered to the Harness. Persisted across remounts. */
  carriedHistory?: string | null;
  /** See `Conversation.carriedBy` and `Conversation.rewind`. */
  carriedBy?: Conversation["carriedBy"];
  rewind?: Conversation["rewind"];
  forkedFrom: Conversation["forkedFrom"];
  run: {
    active: boolean;
    activity: ConversationRunActivity;
  };
};

export type RestoreConversationSessionInput = {
  sideQuestionOf?: string;
  panelId?: string;
  initialConversationId?: string | null;
  provider: ProviderId;
  model: string;
  workspaceRoot: string | null;
  /** Branch currently checked out when a new Conversation identity is
   *  created. Restored Conversations keep their own recorded branch. */
  workspaceBranch?: string | null;
  /** A composer handoff that semantically starts a new Conversation must not
   *  inherit this panel's durable binding or latest saved Conversation. */
  startFresh?: boolean;
  createId?: () => string;
};

export type ConversationSessionAction =
  /** The Harness accepted a turn of this conversation: what its request
   *  carried — the imported history, the removed messages — is recorded. */
  | { type: "turn-accepted"; messageId: string; rewind?: RemovedMessage[] }
  /** The person took out the message at `messageIndex` and all after it
   *  (Retry, Edit, Delete). */
  | { type: "rewound"; messageIndex: number; at: number }
  | { type: "messages-replaced"; messages: Msg[] }
  | {
      type: "configured";
      provider?: ProviderId;
      model?: string;
      workspaceRoot?: string | null;
    }
  | { type: "fresh-started"; conversationId: string; branch?: string | null }
  | { type: "branch-captured"; branch: string }
  | { type: "resumed"; conversation: Conversation }
  | {
      type: "branched";
      conversationId: string;
      messageIndex: number;
      mode: "chat" | "worktree";
      createdAt: number;
    }
  | {
      type: "run-started";
      activity?: ConversationRunActivity;
      /** The pair this Run actually dispatched with. */
      provider?: ProviderId;
      model?: string;
    }
  /** Rust's `run_started`: the pair the Run is about to use. On Auto this is
   *  the first moment the thread's real Provider is known. */
  | { type: "origin-resolved"; provider: ProviderId; model: string }
  | { type: "run-settled" };

function workspaceMatches(conversation: Conversation, workspaceRoot: string | null): boolean {
  return !workspaceRoot || !conversation.cwd || conversation.cwd === workspaceRoot;
}

/**
 * Restore one Conversation session in precedence order: an explicit reattach,
 * the panel's durable binding, the primary panel's latest Conversation, then a
 * fresh identity. The entire saved Conversation is adopted in one read.
 */
export function restoreConversationSession({
  sideQuestionOf,
  panelId,
  initialConversationId,
  provider,
  model,
  workspaceRoot,
  workspaceBranch = null,
  startFresh = false,
  createId = genId,
}: RestoreConversationSessionInput): ConversationSession {
  if (startFresh) {
    return {
      sideQuestionOf,
      conversationId: createId(),
      messages: [],
      provider,
      model,
      workspaceRoot,
      branch: workspaceBranch,
      worktree: null,
      delegateSession: null,
      carriedHistory: null,
      carriedBy: null,
      rewind: null,
      forkedFrom: null,
      run: { active: false, activity: null },
    };
  }

  const conversations = loadConversations<Conversation>();
  const byId = new Map(conversations.map((conversation) => [conversation.id, conversation]));
  const explicitId = initialConversationId || null;
  const panelBinding = panelId ? loadPanelSession(panelId) : null;
  const boundConversation = panelBinding ? byId.get(panelBinding.convoId) : undefined;
  const panelWorkspaceMatches =
    !panelBinding ||
    panelBinding.workspaceRoot === undefined ||
    panelBinding.workspaceRoot === workspaceRoot;
  const boundProvider = panelBinding?.provider ?? provider;
  const bindingIsScoped =
    panelBinding?.workspaceRoot !== undefined && panelBinding.provider !== undefined;
  const canUsePanelBinding =
    !!panelBinding &&
    panelWorkspaceMatches &&
    (bindingIsScoped ||
      isDelegateProvider(boundProvider) ||
      (!!boundConversation && workspaceMatches(boundConversation, workspaceRoot)));
  const latestId =
    !explicitId &&
    !canUsePanelBinding &&
    !isDelegateProvider(provider) &&
    (!panelId || panelId === "ai-main")
      ? latestRestorableConversationId(workspaceRoot, provider)
      : null;
  const conversationId =
    explicitId ??
    (canUsePanelBinding ? panelBinding?.convoId ?? null : null) ??
    latestId ??
    createId();
  const saved = byId.get(conversationId);

  // The binding records where this panel last dispatched THIS conversation, so
  // it outranks the stored record for the next turn — a mid-thread Provider
  // switch survives a remount. Explicitly opening a saved conversation uses
  // its latest dispatched pair instead of an older panel preference.
  const bindingProvider =
    !explicitId && canUsePanelBinding && panelBinding?.convoId === conversationId
      ? panelBinding.provider
      : undefined;

  const restoredProvider = bindingProvider ?? saved?.provider ?? provider;
  const restoredModel = saved?.provider && saved.provider !== restoredProvider
    ? switchModelForProvider(restoredProvider)
    : saved?.model || model;
  return {
    conversationId,
    sideQuestionOf: saved?.sideQuestionOf ?? sideQuestionOf,
    messages: saved?.msgs ?? [],
    provider: restoredProvider,
    model: restoredModel,
    originProvider: saved?.provider,
    originModel: saved?.model ?? undefined,
    workspaceRoot,
    // A restored Conversation without branch metadata predates branch
    // capture. Treat that as unknown: assigning today's checked-out branch
    // would rewrite its history and make navigation look like branch creation.
    // A genuinely new identity still snapshots the live branch.
    branch: saved ? saved.branch ?? null : workspaceBranch,
    worktree: saved?.worktree ?? null,
    delegateSession: saved?.delegateSession ?? null,
    carriedHistory: saved?.carriedHistory ?? null,
    carriedBy: saved?.carriedBy,
    rewind: saved?.rewind,
    forkedFrom: saved?.forkedFrom ?? null,
    run: { active: false, activity: null },
  };
}

export function conversationSessionReducer(
  session: ConversationSession,
  action: ConversationSessionAction,
): ConversationSession {
  switch (action.type) {
    case "messages-replaced":
      return { ...session, messages: action.messages };
    case "configured":
      return {
        ...session,
        provider: action.provider ?? session.provider,
        model: action.model ?? session.model,
        workspaceRoot:
          action.workspaceRoot === undefined ? session.workspaceRoot : action.workspaceRoot,
      };
    case "fresh-started":
      return {
        ...session,
        conversationId: action.conversationId,
        messages: [],
        // A new identity has produced nothing yet — its first Run stamps it.
        originProvider: undefined,
        originModel: undefined,
        branch: action.branch ?? null,
        worktree: null,
        delegateSession: null,
        carriedHistory: null,
        carriedBy: null,
        rewind: null,
        forkedFrom: null,
        run: { active: false, activity: null },
      };
    case "branch-captured":
      return { ...session, branch: action.branch };
    case "resumed": {
      const conversation = action.conversation;
      const provider = conversation.provider ?? session.provider;
      // A thread without a recorded model keeps the panel's — unless it lands
      // on another Provider, where that model means nothing (a Claude Code
      // session carried in from a DeepSeek chat showed "deepseek-v4.1" in
      // its composer). Then it starts where a switch to that Provider would.
      // A recorded model that plainly belongs to another Provider (saved by
      // the bug above before it was fixed) counts as none.
      const recorded = conversation.model && !isForeignModelFor(provider, conversation.model) ? conversation.model : "";
      const model = recorded || (provider === session.provider ? session.model : switchModelForProvider(provider));
      return {
        ...session,
        sideQuestionOf: conversation.sideQuestionOf,
        conversationId: conversation.id,
        messages: conversation.msgs,
        provider,
        model,
        originProvider: conversation.provider,
        originModel: conversation.model ?? undefined,
        branch: conversation.branch ?? null,
        worktree: conversation.worktree ?? null,
        delegateSession: conversation.delegateSession ?? null,
        carriedHistory: conversation.carriedHistory ?? null,
        carriedBy: conversation.carriedBy ?? null,
        rewind: conversation.rewind ?? null,
        forkedFrom: conversation.forkedFrom ?? null,
        run: { active: false, activity: null },
      };
    }
    case "branched":
      return {
        ...session,
        conversationId: action.conversationId,
        messages: session.messages.slice(0, action.messageIndex + 1),
        // A branch keeps part of the thread; the CLI's session holds all of
        // it, so continuing that session here would answer the wrong history.
        delegateSession: null,
        // A new id: the Harness holds none of these messages under it.
        carriedHistory: carriedInto(session),
        carriedBy: null,
        rewind: null,
        forkedFrom: {
          conversationId: session.conversationId,
          title: deriveTitle(session.messages),
          messageIndex: action.messageIndex,
          createdAt: action.createdAt,
          mode: action.mode,
        },
        run: { active: false, activity: null },
      };
    case "run-started":
      return {
        ...session,
        // The thread's origin is its FIRST dispatched pair, and a later Run
        // never moves it: a thread that tried another Provider for one turn
        // is still filed, marked and reopened as the thread it began as. Each
        // message keeps its own stamp for what actually answered it.
        //
        // `auto` is not a pair: the router answers in `run_started`
        // (`origin-resolved` below). Stamping the picker's sentinel filed the
        // thread under no Provider, and it vanished from the rail.
        ...(session.originProvider || isAutoProvider(action.provider ?? session.provider)
          ? {}
          : { originProvider: action.provider ?? session.provider, originModel: action.model ?? session.model }),
        run: { active: true, activity: action.activity ?? null },
      };
    case "origin-resolved":
      // Only fills an origin nobody stamped — an Auto thread's first Run —
      // or one that named OpenRouter's router, which is not a model: the
      // thread began on whichever model it answered with (`route_locked`).
      // A thread that began elsewhere keeps the pair it began on.
      return session.originProvider && session.originModel !== OPENROUTER_ROUTER
        ? session
        : { ...session, originProvider: action.provider, originModel: action.model };
    case "turn-accepted": {
      // What was removed while the turn was starting is the next one's to say.
      const left = session.rewind?.filter((m) => !action.rewind?.some((sent) =>
        sent.messageId === m.messageId && sent.text === m.text && sent.sentAt === m.sentAt && sent.removedAt === m.removedAt));
      return {
        ...session,
        rewind: left?.length ? left : null,
        carriedHistory: null,
        carriedBy: session.carriedHistory != null
          ? { from: session.carriedHistory, messageId: action.messageId }
          : session.carriedBy ?? null,
      };
    }
    case "rewound": {
      const removed = session.messages
        .slice(action.messageIndex)
        .filter((m): m is Extract<Msg, { role: "user" }> => m.role === "user" && !m.unsent);
      const next = { ...session, messages: session.messages.slice(0, action.messageIndex) };
      // Never sent: nothing but this screen ever knew them.
      if (!removed.length) return next;
      next.rewind = [
        ...(session.rewind ?? []),
        ...removed.map((m) => m.messageId
          ? { messageId: m.messageId, removedAt: action.at }
          : { text: m.content, ...(m.ts === undefined ? {} : { sentAt: m.ts }), removedAt: action.at }),
      ];
      // What was imported lives in the CLI's session alone, which also holds
      // what was just removed: the next turn starts a new one and carries it.
      if (session.delegateSession) {
        next.delegateSession = null;
        next.carriedHistory = carriedInto(session);
      }
      const { carriedBy } = session;
      if (carriedBy && removed.some((m) => m.messageId === carriedBy.messageId)) {
        next.carriedHistory = carriedBy.from;
        next.carriedBy = null;
      }
      return next;
    }
    case "run-settled":
      return { ...session, run: { active: false, activity: null } };
  }
}

/** Whose history these messages are, for a turn the Harness knows none of
 *  them under. */
export function carriedInto(session: Pick<ConversationSession, "carriedHistory" | "originProvider" | "provider">): string {
  return session.carriedHistory ?? carriedFrom(session.originProvider ?? session.provider);
}

/** The Conversation's recorded branch is historical truth. Older snapshots
 * without branch metadata remain unknown instead of borrowing today's branch. */
export function displayedConversationBranch(
  conversationBranch: string | null | undefined,
): string | null {
  return conversationBranch ?? null;
}

/** Injectable durable write, so tests can prove the binding lands without a
 *  real localStorage. Production uses `savePanelSession`. */
export type PanelBindingWrite = (panelId: string, binding: PanelSession) => void;

/** The durable panel↔Conversation binding this session state implies. */
export function sessionPanelBinding(session: ConversationSession): PanelSession {
  return {
    convoId: session.conversationId,
    provider: session.provider,
    workspaceRoot: session.workspaceRoot,
  };
}

/** The single place the durable panel binding is written. AiPanel's delegate
 *  panels call this directly (their binding must be durable the moment the
 *  provider/convo pair binds, not on a transition); everything else goes
 *  through `applyConversationSessionTransition` below. */
export function persistConversationSessionBinding(
  panelId: string,
  session: ConversationSession,
  write: PanelBindingWrite = savePanelSession,
): void {
  write(panelId, sessionPanelBinding(session));
}

/** Which transitions must land in the durable panel binding. Identity changes
 *  (fresh, resume, branch) and Provider changes rebind the panel; a Run start
 *  re-asserts the binding so a mid-run view switch reattaches to this
 *  Conversation even when it was restored without ever transitioning.
 *  Message streaming and Run settle change no binding field. */
function transitionRebindsPanel(action: ConversationSessionAction): boolean {
  switch (action.type) {
    case "fresh-started":
    case "resumed":
    case "branched":
    case "run-started":
    case "origin-resolved":
      return true;
    case "configured":
      return action.provider !== undefined || action.workspaceRoot !== undefined;
    case "turn-accepted":
    case "rewound":
    case "messages-replaced":
    case "branch-captured":
    case "run-settled":
      return false;
  }
}

/**
 * Apply one transition *and* its durable persist. The reducer above stays
 * pure (React mirrors state through it), but an identity transition is not
 * complete until the panel binding is durable — previously each call site had
 * to remember its own `savePanelSession`, and ~8 scattered writes kept that
 * promise by hand. Returns the next session; the binding write happens here.
 */
export function applyConversationSessionTransition(
  session: ConversationSession,
  action: ConversationSessionAction,
  panelId: string | null | undefined,
  write?: PanelBindingWrite,
): ConversationSession {
  const next = conversationSessionReducer(session, action);
  if (panelId && transitionRebindsPanel(action)) {
    persistConversationSessionBinding(panelId, next, write);
  }
  return next;
}

/** Build the durable Conversation snapshot. An unsent draft can name an empty
 * session without becoming a sent message. Empty assistant placeholders are removed. */
export function snapshotConversationSession(
  session: ConversationSession,
  updatedAt = Date.now(),
  draft = "",
): Conversation | null {
  const messages = messagesForPersist(session.messages);
  if (messages.length === 0 && !draft) return null;
  // The first stamped message is the thread's start. `upsertConversation`
  // keeps whatever the stored record already had, so this only ever sets it
  // on the first save.
  const firstStamped = messages.find((m) => typeof (m as { ts?: number }).ts === "number");
  return {
    sideQuestionOf: session.sideQuestionOf,
    id: session.conversationId,
    title: deriveTitle(messages.length ? messages : [{ role: "user", content: draft }]),
    msgs: messages,
    updatedAt,
    createdAt: (firstStamped as { ts?: number } | undefined)?.ts ?? updatedAt,
    // The thread's own Provider/model, never the panel's current dispatch
    // target — history rows and Mission Control read this snapshot.
    provider: session.originProvider ?? session.provider,
    model: session.originModel ?? session.model,
    cwd: session.workspaceRoot,
    branch: session.branch,
    worktree: session.worktree,
    delegateSession: session.delegateSession ?? null,
    carriedHistory: session.carriedHistory ?? null,
    ...(session.carriedBy ? { carriedBy: session.carriedBy } : {}),
    ...(session.rewind?.length ? { rewind: session.rewind } : {}),
    forkedFrom: session.forkedFrom ?? null,
  };
}
