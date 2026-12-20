import { confirm } from "@tauri-apps/plugin-dialog";
import { getAgentRunStatus, isActiveRunStatus, readAgentRunEvents } from "./agent/client";
import { providerName } from "./agent/providers";
import type { Conversation } from "./components/ai/types";
import { loadConversations, persistConversation } from "./components/ai/storedConversations";
import { eventsToConversation } from "./components/ai/replayConversation";
import { runConversationMove } from "./components/ai/MoveToMachine";
import { conversationMachine, refreshConversationMachines } from "./conversationMachines";
import { isRemoteProvider, machinesList, machineLabel, takeMoveRequest, type Machine, type MoveSource as Source } from "./ipc/machines";
import { errMessage } from "./errors";
import { conversationPlacements } from "./ipc/placement";
import { workspaceTrustStatus } from "./ipc/workspaceTrust";
import { machineChoice } from "./machineChoice";
import { checkAtDispatch } from "./machineStatus";
import { fetchCliSessionRun } from "./runs";
import { notify } from "./toast";


export function resolveDestination(machines: Machine[], name: string) {
  const matches = machines.filter(m => m.id === name || machineLabel(m) === name);
  if (matches.length !== 1) throw new Error("Specify one unique machine name from Settings → Machines.");
  return matches[0];
}

// The MCP response has to reach the original agent before its turn can settle.
// Never wait for the operator inside the tool call.
async function resolveSource(source: Source) {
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
      };
    } else if (!isActiveRunStatus(await getAgentRunStatus(source.run))) {
      const convo = loadConversations<Conversation>().find(c => c.id === source.run);
      if (!convo?.provider || !isRemoteProvider(convo.provider) || convo.sideQuestionOf
          || convo.cwd !== source.root || !convo.msgs.length) {
        throw new Error("Open this local coding conversation in Klide before requesting a move.");
      }
      return { id: convo.id, title: convo.title, root: source.root,
        provider: convo.provider, model: convo.model ?? "default", session: null };
    }
    if (!waiting) notify("Waiting for the current turn to finish before reviewing the move.");
    waiting = true;
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new Error("The conversation is still busy. Request the move again when it’s idle.");
}

export async function reviewMove(ticket: string, open: (c: Conversation) => void) {
  const request = await takeMoveRequest(ticket);
  const machine = resolveDestination(await machinesList(), request.machine);
  const { id, title, root, provider, model, session } = await resolveSource(request.source);
  await refreshConversationMachines();
  if (conversationMachine(id)) throw new Error("This conversation is already on a remote machine.");
  if (!(await workspaceTrustStatus(root)).trusted) throw new Error("Review and trust the project in Klide before moving it.");
  const label = machineLabel(machine);
  const approved = await confirm([
    `Move this ${providerName(provider)} conversation to ${label}?`,
    `“${title.replace(/\s+/g, " ").slice(0, 100)}”`,
    `Session  ${session ?? id}\nProject  ${root}\nHost  ${machine.sshHost}`,
    "Klide will send the native session, conversation history and project files, including uncommitted changes and non-ignored new files.",
    session ? "Leave the original session idle. Continue in Klide after the move." : "Your next message will run there.",
  ].join("\n\n"), { title: "Move conversation", okLabel: "Move", cancelLabel: "Cancel" });
  if (!approved) return;

  const current = resolveDestination(await machinesList(), request.machine);
  const changed = "The destination changed. Request the move again.";
  if (current.id !== machine.id || current.sshHost !== machine.sshHost ||
      current.checkouts?.[root] !== machine.checkouts?.[root]) throw new Error(changed);
  const check = await checkAtDispatch(machine.id, root);
  if (check?.state !== "done") throw new Error(check?.state === "failed" ? check.error : "Connection not verified.");
  const choice = machineChoice(check.status, root, provider, model);
  // No checkout yet is fine: runConversationMove puts the project there first.
  if (choice.host !== machine.sshHost) throw new Error(changed);
  try {
    if (!await runConversationMove(id, choice, root, { session, provider, host: choice.host, checkout: choice.checkout || null })) return;
  } finally {
    await refreshConversationMachines();
  }
  if (!session) {
    if (conversationMachine(id) !== machine.id) throw new Error("Couldn’t verify the new placement. Open Remote conversations.");
    return;
  }

  // Retry only replay. The transfer already bound this run to the reviewed
  // checkout, even for a local repo that machine browsing cannot discover.
  const openTransferred = async (retry = false): Promise<void> => {
    try {
      if (retry) {
        const target = (await machinesList()).find(m => m.id === machine.id);
        if (target?.sshHost !== machine.sshHost) throw new Error("The destination changed.");
        if (!(await workspaceTrustStatus(root)).trusted) throw new Error("Review the project’s trust settings.");
        await refreshConversationMachines();
      }
      if (conversationMachine(id) !== machine.id || (await conversationPlacements())[id] !== machine.id) {
        throw new Error("Couldn’t verify the new placement.");
      }
      const events = await readAgentRunEvents(id);
      const first = events[0];
      if (first?.type !== "run_started" || first.runId !== id || first.provider !== provider) {
        throw new Error("Couldn’t verify the transferred history.");
      }
      const snapshot = eventsToConversation(events, id, title);
      const saved = persistConversation({ ...snapshot, provider, model, cwd: root }).find(c => c.id === id);
      if (!saved) throw new Error("Couldn’t save the conversation on this Mac.");
      open(saved);
    } catch (error) {
      notify(`Moved to ${label}, but couldn’t open the conversation — ${errMessage(error)}`, {
        tone: "error",
        action: { label: "Retry opening", run: () => openTransferred(true) },
      });
    }
  };
  await openTransferred();
}
