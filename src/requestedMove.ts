import { getAgentRunStatus, isActiveRunStatus, readAgentRunEvents } from "./agent/client";
import type { Conversation } from "./components/ai/types";
import { loadConversations, persistConversation } from "./components/ai/storedConversations";
import { eventsToConversation } from "./components/ai/replayConversation";
import { runConversationMove } from "./components/ai/MoveToMachine";
import { showMoveCard, type MoveCardControl } from "./components/moveCardHost";
import { errMessage } from "./errors";
import { conversationMachine, refreshConversationMachines } from "./conversationMachines";
import { isRemoteProvider, machinesList, machineLabel, takeMoveRequest, type Machine, type MoveSource } from "./ipc/machines";
import { conversationPlacements } from "./ipc/placement";
import { workspaceTrustStatus } from "./ipc/workspaceTrust";
import { machineChoice } from "./machineChoice";
import { checkAtDispatch } from "./machineStatus";
import { moveNetworkError } from "./moveNetwork";
import { fetchCliSessionRun } from "./runs";
import { notify } from "./toast";


export function resolveDestination(machines: Machine[], name: string) {
  const matches = machines.filter(m => m.id === name || machineLabel(m) === name);
  if (matches.length !== 1) throw new Error("Specify one unique machine name from Settings → Machines.");
  return matches[0];
}

// The MCP response has to reach the original agent before its turn can settle.
// Never wait for the operator inside the tool call.
async function resolveSource(source: MoveSource) {
  const deadline = Date.now() + 120_000;
  let waiting = false;
  while (Date.now() < deadline) {
    if (source.kind === "native") {
      const run = await fetchCliSessionRun(source.provider, source.session);
      if (!run?.cwd || run.id !== source.session || run.source !== source.provider) {
        throw new Error("Couldn’t locate this exact native session and its project.");
      }
      if (run.status === "done") return {
        id: `external-${source.provider}-${source.session}`, title: run.title, root: run.cwd,
        provider: source.provider, model: run.model ?? "default", session: source.session,
        // Codex's raw record count includes tool traffic and internal events.
        stats: {
          messages: run.exchanges ?? (run.source === "codex" ? undefined : run.messageCount),
          context: run.contextTokens,
        },
      };
    } else if (!isActiveRunStatus(await getAgentRunStatus(source.run))) {
      const convo = loadConversations<Conversation>().find(c => c.id === source.run);
      if (!convo?.provider || !isRemoteProvider(convo.provider) || convo.sideQuestionOf
          || convo.cwd !== source.root || !convo.msgs.length) {
        throw new Error("Open this local coding conversation in Klide before requesting a move.");
      }
      // Prompts and replies, and the size the latest reply worked with.
      const spoken = convo.msgs.filter(m => m.role === "user" || m.role === "assistant");
      const meta = [...convo.msgs].reverse()
        .map(m => ("meta" in m ? m.meta : undefined))
        .find(m => m?.promptTokens != null);
      const context = meta ? (meta.promptTokens ?? 0) + (meta.tokens ?? 0) : undefined;
      return { id: convo.id, title: convo.title, root: source.root,
        provider: convo.provider, model: convo.model ?? "default", session: null,
        stats: { messages: spoken.length, context } };
    }
    if (!waiting) notify("Waiting for the current turn to finish before reviewing the move.");
    waiting = true;
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new Error("The conversation is still busy. Request the move again when it’s idle.");
}

export async function reviewMove(ticket: string, open: (c: Conversation) => void) {
  const request = await takeMoveRequest(ticket);
  // Anything that stops the move shows on the card, with Try again, even
  // before the conversation is known well enough to review.
  let card: MoveCardControl | null = null;
  let ready: Awaited<ReturnType<typeof prepare>>;
  for (;;) {
    try {
      ready = await prepare(request.machine, request.source);
      break;
    } catch (error) {
      card ??= showMoveCard(roughFields(request.machine, request.source));
      card.failed(errMessage(error));
      if (!(await card.approved())) return;
    }
  }
  let { machine, source } = ready;
  const fields = {
    provider: source.provider, title: source.title.replace(/\s+/g, " "), project: source.root,
    machine: machineLabel(machine), stats: source.stats,
  };
  if (card) card.review(fields); else card = showMoveCard(fields);
  let retry = false;
  while (await card.approved()) {
    let moved = false;
    try {
      // Moving from the click: no Cancel is left to press while it runs.
      card.step("files");
      // Try again starts from the top: the machine, the session, trust.
      if (retry) ({ machine, source } = await prepare(request.machine, request.source));
      await sendApproved(request.machine, machine, source, card);
      moved = true;
      // From here the conversation is on the machine: nothing below may
      // offer to move it again. Opening it is a bonus.
      const retryOpening = async (): Promise<void> => {
        try {
          const target = (await machinesList()).find(m => m.id === machine.id);
          if (target?.sshHost !== machine.sshHost) throw new Error("The destination changed.");
          if (!(await workspaceTrustStatus(source.root)).trusted) throw new Error("Review the project’s trust settings.");
          await refreshConversationMachines();
          const saved = await openLanded(machine, source);
          if (saved) open(saved);
        } catch (error) {
          report(error);
        }
      };
      const report = (error: unknown) => notify(
        `Moved to ${machineLabel(machine)}, but couldn’t open the conversation — ${errMessage(error)}`,
        { tone: "error", action: { label: "Retry opening", run: retryOpening } },
      );
      card.step("start");
      const landed = await openLanded(machine, source).catch(error => { report(error); return null; });
      if (await card.done(!!landed) && landed) open(landed);
      return;
    } catch (error) {
      if (moved) throw error;
      card.failed(errMessage(error));
      retry = true;
    }
  }
}

/** Everything that must hold before the operator is asked. */
async function prepare(name: string, request: MoveSource) {
  const machine = resolveDestination(await machinesList(), name);
  const source = await resolveSource(request);
  await refreshConversationMachines();
  if (conversationMachine(source.id)) throw new Error("This conversation is already on a remote machine.");
  if (!(await workspaceTrustStatus(source.root)).trusted) throw new Error("Review and trust the project in Klide before moving it.");
  return { machine, source };
}

/** What the card can say before the conversation is resolved. */
function roughFields(machine: string, source: MoveSource) {
  if (source.kind === "native") return { provider: source.provider, title: "This conversation", project: "", machine };
  const convo = loadConversations<Conversation>().find(c => c.id === source.run);
  return { provider: convo?.provider, title: convo?.title.replace(/\s+/g, " ") || "This conversation", project: source.root, machine };
}

type Source = Awaited<ReturnType<typeof resolveSource>>;

/** The move itself, after Move: checks again, then sends everything. */
async function sendApproved(name: string, machine: Machine, source: Source, card: MoveCardControl) {
  const { id, root, provider, model, session } = source;
  card.step("files");
  const current = resolveDestination(await machinesList(), name);
  const changed = "The destination changed. Request the move again.";
  if (current.id !== machine.id || current.sshHost !== machine.sshHost ||
      current.checkouts?.[root] !== machine.checkouts?.[root]) throw new Error(changed);
  const check = await checkAtDispatch(machine.id, root);
  if (check?.state !== "done") throw new Error(check?.state === "failed" ? check.error : "Connection not verified.");
  if (check.status.setup.connection === "offline") {
    throw new Error(moveNetworkError(check.status) ?? check.status.caption);
  }
  const choice = machineChoice(check.status, root, provider, model);
  // No checkout yet is fine: runConversationMove puts the project there first.
  if (choice.host !== machine.sshHost) throw new Error(changed);
  const refresh = () => Promise.resolve().then(refreshConversationMachines).catch(() => {});
  try {
    await runConversationMove(id, choice, root, { session, provider, host: choice.host, checkout: choice.checkout || null }, { onStep: card.step });
  } catch (error) {
    await refresh();
    throw error;
  }
  // Sent: nothing after this line may throw back into Try again.
  await refresh();
}

/** After the send: the conversation to open here, once it's confirmed there. */
async function openLanded(machine: Machine, source: Source): Promise<Conversation | null> {
  const { id, title, root, provider, model, session } = source;
  if (conversationMachine(id) !== machine.id) throw new Error("Couldn’t verify the new placement.");
  if (!session) return loadConversations<Conversation>().find(c => c.id === id) ?? null;
  // Replay the reviewed binding directly, even for repos with no saved checkout or origin.
  if ((await conversationPlacements())[id] !== machine.id) throw new Error("Couldn’t verify the new placement.");
  const events = await readAgentRunEvents(id);
  const first = events[0];
  if (first?.type !== "run_started" || first.runId !== id || first.provider !== provider) {
    throw new Error("Couldn’t verify the transferred history.");
  }
  const snapshot = eventsToConversation(events, id, title);
  const saved = persistConversation({ ...snapshot, provider, model, cwd: root }).find(c => c.id === id);
  if (!saved) throw new Error("Couldn’t open it here: open it from the machine.");
  return saved;
}
