import { getAgentRunStatus, isActiveRunStatus, readAgentRunEvents } from "./agent/client";
import type { Conversation } from "./components/ai/types";
import { loadConversations, persistConversation } from "./components/ai/storedConversations";
import { eventsToConversation } from "./components/ai/replayConversation";
import { runConversationMove } from "./components/ai/MoveToMachine";
import { showMoveCard, type MoveCardControl } from "./components/moveCardHost";
import { errMessage } from "./errors";
import { conversationMachine, refreshConversationMachines } from "./conversationMachines";
import { agentInstallActions, REMOTE_AGENTS, isRemoteProvider, machinesList, machineLabel, nativeMoveWorkspace, takeMoveRequest, type Machine, type MoveSource } from "./ipc/machines";
import { conversationPlacements } from "./ipc/placement";
import { workspaceTrustStatus } from "./ipc/workspaceTrust";
import { delegateLabel } from "./delegates";
import { helperOutdated, updateMachineHelper } from "./machineHelperUpdate";
import { remoteNeed } from "./machineReadiness";
import { machineChoice } from "./machineChoice";
import { checkAtDispatch } from "./machineStatus";
import { moveNetworkError } from "./moveNetwork";
import { generalFolder } from "./projectPaths";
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
      if (!run || run.id !== source.session || run.source !== source.provider) {
        throw new Error("Couldn’t locate this exact native session.");
      }
      if (run.status === "done") {
        const workspace = await nativeMoveWorkspace(source.provider, source.session, run.cwd);
        const project = workspace.project && run.cwd ? run.cwd : null;
        return {
          id: `external-${source.provider}-${source.session}`, title: run.title,
          root: project ?? workspace.general, nativeCwd: run.cwd, generalRoot: workspace.general,
          provider: source.provider, model: run.model ?? "default", session: source.session,
          // Codex's raw record count includes tool traffic and internal events.
          stats: {
            messages: run.exchanges ?? (run.source === "codex" ? undefined : run.messageCount),
            context: run.contextTokens,
          },
        };
      }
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
      return { id: convo.id, title: convo.title, root: source.root, nativeCwd: null, generalRoot: null,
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
  let ready: Ready;
  for (;;) {
    try {
      const found = await prepare(request.machine, request.source);
      if (found.placed !== null) {
        card ??= showMoveCard(roughFields(request.machine, request.source));
        return await offerOpen(found.placed, request.source, card, open);
      }
      ready = found;
      break;
    } catch (error) {
      card ??= showMoveCard(roughFields(request.machine, request.source));
      card.failed(errMessage(error));
      if (!(await card.approved())) return;
    }
  }
  const { machine, source: initial } = ready;
  let source = initial;
  const fields = () => ({
    provider: source.provider, title: source.title.replace(/\s+/g, " "),
    project: initial.root === initial.generalRoot ? "General" : initial.root,
    general: source.root === source.generalRoot,
    onToggleGeneral: initial.generalRoot && initial.root !== initial.generalRoot ? toggleGeneral : undefined,
    machine: machineLabel(machine), stats: source.stats,
  });
  function toggleGeneral() {
    if (!initial.generalRoot) return;
    source = source.root === initial.generalRoot ? initial : { ...initial, root: initial.generalRoot };
    card?.review(fields());
  }
  if (card) card.review(fields()); else card = showMoveCard(fields());
  let retry = false;
  while (await card.approved()) {
    let moved = false;
    try {
      // Moving from the click: no Cancel is left to press while it runs.
      card.setup("checking");
      // Try again starts from the top: the machine, the session, trust.
      if (retry) {
        const fresh = await prepare(request.machine, request.source);
        // The earlier attempt got there after all.
        if (fresh.placed !== null) return await offerOpen(fresh.placed, request.source, card, open);
        if (fresh.source.root !== initial.root || fresh.source.nativeCwd !== initial.nativeCwd ||
            fresh.source.generalRoot !== initial.generalRoot || fresh.source.provider !== initial.provider) {
          throw new Error("The conversation changed. Request the move again.");
        }
      }
      if (source.root !== source.generalRoot && !(await workspaceTrustStatus(source.root)).trusted) {
        throw new Error("Review and trust the project in Klide before moving it.");
      }
      const status = await prepareDestination(request.machine, machine, source, card);
      if (!status) {
        // Installing a CLI never authorizes sending files or history.
        retry = true;
        card.review(fields());
        continue;
      }
      await sendApproved(machine, source, card, status);
      moved = true;
      // From here the conversation is on the machine: nothing below may
      // offer to move it again. Opening it is a bonus.
      const retryOpening = async (): Promise<void> => {
        try {
          const target = (await machinesList()).find(m => m.id === machine.id);
          if (target?.sshHost !== machine.sshHost) throw new Error("The destination changed.");
          if (source.root !== source.generalRoot && !(await workspaceTrustStatus(source.root)).trusted) throw new Error("Review the project’s trust settings.");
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

type Ready = { placed: null; machine: Machine; source: Source };

const conversationId = (source: MoveSource) =>
  source.kind === "native" ? `external-${source.provider}-${source.session}` : source.run;

/** Everything that must hold before the operator is asked, or the machine the
 *  conversation already lives on. That is asked first: it needs no idle turn. */
async function prepare(name: string, request: MoveSource): Promise<Ready | { placed: string }> {
  await refreshConversationMachines();
  const placed = conversationMachine(conversationId(request));
  if (placed) return { placed };
  const machine = resolveDestination(await machinesList(), name);
  return { placed: null, machine, source: await resolveSource(request) };
}

/** Asked to move a conversation that already moved: say where it is and open it. */
async function offerOpen(machineId: string, request: MoveSource, card: MoveCardControl, open: (c: Conversation) => void) {
  const id = conversationId(request);
  const stored = () => loadConversations<Conversation>().find(c => c.id === id);
  const machine = (await machinesList().catch(() => [])).find(m => m.id === machineId);
  const known = stored();
  let wanted = await card.already({
    ...roughFields(machine ? machineLabel(machine) : "another machine", request),
    ...(known && { provider: known.provider, title: known.title.replace(/\s+/g, " "), project: known.cwd ?? "", general: !!generalFolder(known.cwd) }),
  });
  while (wanted) {
    try {
      let saved = stored() ?? null;
      if (!saved) {
        if (!machine) throw new Error("That machine is no longer in Settings → Machines.");
        saved = await openLanded(machine, await resolveSource(request));
      }
      if (!saved) throw new Error("Couldn’t open it here: open it from the machine.");
      card.close();
      open(saved);
      return;
    } catch (error) {
      card.failed(errMessage(error));
      wanted = await card.approved();
    }
  }
}

/** What the card can say before the conversation is resolved. */
function roughFields(machine: string, source: MoveSource) {
  if (source.kind === "native") return { provider: source.provider, title: "This conversation", project: "", machine };
  const convo = loadConversations<Conversation>().find(c => c.id === source.run);
  return { provider: convo?.provider, title: convo?.title.replace(/\s+/g, " ") || "This conversation", project: source.root, machine };
}

type Source = Awaited<ReturnType<typeof resolveSource>>;

const changed = "The destination changed. Request the move again.";

async function checkedDestination(name: string, machine: Machine, root: string) {
  const current = resolveDestination(await machinesList(), name);
  if (current.id !== machine.id || current.sshHost !== machine.sshHost ||
      current.checkouts?.[root] !== machine.checkouts?.[root]) throw new Error(changed);
  const check = await checkAtDispatch(machine.id, root);
  if (check?.state !== "done") throw new Error(check?.state === "failed" ? check.error : "Connection not verified.");
  const { status } = check;
  if (status.setup.connection === "offline") throw new Error(moveNetworkError(status) ?? status.caption);
  if (status.id !== machine.id || status.sshHost !== machine.sshHost) throw new Error(changed);
  if (status.setup.connection !== "connected") throw new Error(status.caption);
  return status;
}

async function prepareDestination(name: string, machine: Machine, source: Source, card: MoveCardControl) {
  const { root, provider, model } = source;
  const check = () => checkedDestination(name, machine, root);
  let status = await check();
  if (helperOutdated(status)) {
    card.setup("updating");
    await updateMachineHelper(machine, root, { retry: true, expectedHost: machine.sshHost });
    // The shared updater may have run for a different workspace.
    status = await check();
    if (helperOutdated(status)) throw new Error("Couldn’t update the Run host on " + machineLabel(machine) + ".");
  }
  const need = remoteNeed(provider, model);
  if (!("agent" in need) || status.setup.host !== "ready") return status;
  const id = REMOTE_AGENTS.find(id => id === need.agent);
  if (!id || (status.target?.os === "windows" && id !== "claude-code")) return status;
  const agent = status.setup.agents?.find(a => a.id === id);
  // An absent row, failed version probe or login problem is not an install request.
  if (!agent || agent.version || (agent.state && agent.state !== "missing")) return status;
  const label = delegateLabel(id);
  const installed = await card.install({
    machineId: machine.id, expectedHost: machine.sshHost, action: agentInstallActions[id], label,
  });
  if (installed) {
    card.setup("verifying");
    const verified = await check();
    if (!verified.setup.agents?.some(a => a.id === id && a.version && a.state !== "missing")) {
      throw new Error("Couldn’t verify " + label + " on " + machineLabel(machine) + ".");
    }
  }
  return null;
}

async function sendApproved(machine: Machine, source: Source, card: MoveCardControl, status: Awaited<ReturnType<typeof checkedDestination>>) {
  const { id, root, provider, model, session } = source;
  const choice = machineChoice(status, root, provider, model);
  if (choice.host !== machine.sshHost) throw new Error(changed);
  card.step("files");
  const refresh = () => Promise.resolve().then(refreshConversationMachines).catch(() => {});
  try {
    const general = source.root === source.generalRoot
      ? { cwd: source.nativeCwd, needsCheckout: !!status.projectOnly }
      : undefined;
    await runConversationMove(id, choice, root, {
      session, provider, host: choice.host, checkout: choice.checkout || null, general,
    }, { onStep: card.step });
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
