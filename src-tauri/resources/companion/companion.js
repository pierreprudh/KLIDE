"use strict";

const $ = selector => document.querySelector(selector);
const pairing = $("#pairing");
const pair = $("#pair");
const pairHost = $("#pair-host");
const pairStatus = $("#pair-status");
const pairTitle = $("#pairing-title");
const conversation = $("#conversation");
const title = $("#conversation-title");
const status = $("#status");
const transcript = $("#transcript");
const latest = $("#latest");
const composer = $("#composer");
const message = $("#message");
const sendButton = $("#send");
const composerNote = $("#composer-note");
const chats = $("#chats");
const lists = $("#lists");
const chatsEmpty = $("#chats-empty");
const running = $("#running");
const back = $("#back");
const tabs = [...document.querySelectorAll(".tab")];
const newButton = $("#new");
const changesScreen = $("#changes");
const changesRow = $("#changes-row");
const files = $("#files");
const projectPicker = $("#project");

const STORE = "klide-device";
const OPEN = "klide-conversation";
let current = localStorage.getItem(OPEN); // the conversation on screen
let list = [];                            // [{ id, title, updated, working, waiting, project, agent, reply }]
let draft = null;                         // a new conversation: { from, project, agent }
let draftFrom = null;                     // its last picked project, kept across back/forward
let fresh = 0;                            // until when a just-started conversation may 404
let changes = null;                       // the open conversation's project: /api/changes
let changesAt = -1;                       // the transcript position they were read at
let tab = "all";                          // the Chats tab: "all" or "waiting"
const messages = new Map(); // message id → { element, text }
const cards = new Map();    // card id → card controller
let turn = null;            // the turn being written to
// The space between two facts on one line. Same as src/gap.ts.
const GAP = "\u2003";
let context = "";           // "WORKSPACE" + GAP + "Mode"
let cursor = 0;
let reading = false;
let connected = true;
let retry;
let token = localStorage.getItem(STORE);
let code = new URLSearchParams(location.hash.slice(1)).get("pair");
// Where the conversations run (`/api/host`): this Mac, or a Remote machine.
const where = { name: location.hostname.split(".")[0], machine: false };
const place = () => where.machine ? where.name : "your Mac";
if (location.hash) history.replaceState(null, "", "/");

/* ── small DOM helpers ───────────────────────────────────────────────── */

function make(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

const SVG = "http://www.w3.org/2000/svg";
function glyph(path, size) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("width", size);
  svg.setAttribute("height", size);
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const line = document.createElementNS(SVG, "path");
  line.setAttribute("d", path);
  svg.append(line);
  return svg;
}
const chevron = () => {
  const svg = glyph("M4 6l4 4 4-4", 11);
  svg.classList.add("chevron");
  return svg;
};
const check = () => glyph("M3.5 8.5l3 3 6-7", 14);

function basename(path) {
  return typeof path === "string" ? path.split("/").filter(Boolean).pop() || path : "";
}

function duration(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
}

/* A small, safe Markdown subset: what agents write in a reply. Everything
   goes through textContent, never innerHTML, and only https links open. */
function inline(element, text) {
  for (const piece of text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https:\/\/[^\s)]+\))/)) {
    if (!piece) continue;
    const link = piece.match(/^\[([^\]]+)\]\((https:\/\/[^\s)]+)\)$/);
    if (link) {
      const anchor = make("a", "", link[1]);
      anchor.href = link[2];
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      element.append(anchor);
    } else if (piece.startsWith("`") && piece.endsWith("`") && piece.length > 2) {
      element.append(make("code", "", piece.slice(1, -1)));
    } else if (piece.startsWith("**") && piece.endsWith("**") && piece.length > 4) {
      element.append(make("strong", "", piece.slice(2, -2)));
    } else {
      element.append(piece);
    }
  }
}

function prose(element, text) {
  const out = [];
  text.split(/^```[^\n]*\n?/m).forEach((part, index) => {
    if (index % 2) {
      const pre = make("pre");
      pre.append(make("code", "", part.replace(/\n$/, "")));
      out.push(pre);
      return;
    }
    let block = null; // { kind, element, lines }: what the next line may join
    const close = () => {
      if (block?.lines) inline(block.element, block.lines.join("\n"));
      block = null;
    };
    const open = (kind, tag) => {
      close();
      block = { kind, element: make(tag), lines: [] };
      out.push(block.element);
    };
    for (const line of part.split("\n")) {
      const heading = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
      const item = line.match(/^(\s*)([-*+]|(\d+)[.)])\s+(.*)$/);
      if (!line.trim()) {
        // A blank line inside a list keeps the list; the next line decides.
        if (block?.kind !== "item") close();
      } else if (heading) {
        open("heading", "h2");
        block.lines.push(heading[1]);
        close();
      } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        close();
        out.push(make("hr"));
      } else if (item) {
        const tag = item[3] ? "OL" : "UL";
        close();
        let parent = out.at(-1);
        if (parent?.tagName !== tag) {
          parent = make(tag.toLowerCase());
          if (item[3]) parent.start = Number(item[3]);
          out.push(parent);
        }
        const entry = make("li");
        entry.style.marginLeft = `${Math.min(Math.floor(item[1].length / 2), 4)}em`;
        parent.append(entry);
        block = { kind: "item", element: entry, lines: [item[4]] };
      } else if (/^\s*\|/.test(line)) {
        // A table keeps its columns and scrolls sideways.
        if (block?.kind !== "table") open("table", "pre");
        block.lines.push(line.trim());
      } else if (block?.kind === "item" && /^\s/.test(line)) {
        block.lines.push(line.trim());
      } else {
        if (block?.kind !== "text") open("text", "p");
        block.lines.push(line);
      }
    }
    close();
  });
  element.replaceChildren(...out);
}

/* Replies are drawn once per page, however many pieces of them it carried. */
const dirty = new Set();
function drawReplies() {
  for (const message of dirty) prose(message.element, message.text);
  dirty.clear();
}

/* ── turns ───────────────────────────────────────────────────────────── */

function newTurn(started) {
  const element = make("article", "turn");
  const head = make("div");
  const worked = make("details", "worked");
  worked.hidden = true;
  const label = make("span");
  const summary = make("summary");
  summary.append(label, chevron());
  const steps = make("ul");
  worked.append(summary, steps);
  const body = make("div");
  element.append(head, worked, body);
  transcript.append(element);
  turn = { element, head, worked, label, steps, body, started, tools: new Map(), replies: [], ended: false };
  // Nothing to unfold until the turn has run a step.
  summary.addEventListener("click", event => { if (!steps.children.length) event.preventDefault(); });
  if (started) showWork(turn);
  return turn;
}

function currentTurn() {
  return turn ?? newTurn(undefined);
}

function showWork(current) {
  if (current.ended) return;
  const last = [...current.tools.values()].at(-1);
  current.worked.hidden = false;
  current.worked.dataset.live = "";
  current.label.textContent = last ? `Working${GAP}${last.text}` : "Working";
}

function copyAction(owner) {
  const reply = owner.replies.at(-1);
  if (!reply || owner.element.querySelector(".reply-actions")) return;
  const row = make("div", "reply-actions");
  const copy = make("button");
  copy.type = "button";
  copy.append(glyph("M6 6V4.5A1.5 1.5 0 0 1 7.5 3h5A1.5 1.5 0 0 1 14 4.5v5a1.5 1.5 0 0 1-1.5 1.5H11M4.5 6h5A1.5 1.5 0 0 1 11 7.5v5A1.5 1.5 0 0 1 9.5 14h-5A1.5 1.5 0 0 1 3 12.5v-5A1.5 1.5 0 0 1 4.5 6Z", 16), make("span", "", "Copy"));
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(reply.text);
      copy.lastChild.textContent = "Copied";
      setTimeout(() => { copy.lastChild.textContent = "Copy"; }, 1600);
    } catch {
      copy.lastChild.textContent = "Couldn't copy";
    }
  });
  row.append(copy);
  owner.body.append(row);
}

function endTurn(current, event) {
  current.ended = true;
  if (stopping) {
    stopping = false;
    noteComposer("");
  }
  delete current.worked.dataset.live;
  copyAction(current);
  const steps = current.tools.size;
  const failed = event.text !== "Finished";
  if (!steps && !failed && !current.started) return;
  const spent = current.started && event.ts ? `Worked for ${duration(event.ts - current.started)}` : "Worked";
  const parts = [failed ? event.text : spent];
  if (steps) parts.push(`${steps} ${steps === 1 ? "step" : "steps"}`);
  current.label.textContent = parts.join(GAP);
  current.worked.hidden = false;
  current.worked.querySelector(".chevron").toggleAttribute("hidden", !steps);
  for (const card of cards.values()) {
    if (card.turn === current && !card.closed) card.close("No longer waiting", "muted");
  }
}

/* ── cards ───────────────────────────────────────────────────────────── */

function diffLines(paper, removed, added) {
  paper.classList.add("code", "diff");
  const LIMIT = 14;
  let shown = 0;
  let hidden = 0;
  const lines = (text, sign, kind) => {
    for (const line of String(text ?? "").split("\n")) {
      if (shown >= LIMIT) { hidden += 1; continue; }
      paper.append(make("div", kind, `${sign} ${line}`));
      shown += 1;
    }
  };
  if (removed !== undefined) lines(removed, "−", "remove");
  lines(added, "+", "add");
  if (hidden) paper.append(make("div", "more", `${hidden} more ${hidden === 1 ? "line" : "lines"}`));
}

function countLines(text) {
  return text === undefined || text === "" ? 0 : String(text).split("\n").length;
}

function permissionCard(card, article, collapse, inner) {
  const { command, externalPaths, file_path: file, old_string: before, new_string: after, content } = card.details ?? {};
  const head = make("div", "card-head");
  const paper = make("div", "paper");
  const { patch, cut } = card.details ?? {};
  if (typeof file === "string" && typeof patch === "string") {
    head.append(make("strong", "", basename(file)));
    paper.classList.add("code", "diff");
    for (const line of patch.split("\n")) {
      const kind = line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : "same";
      paper.append(make("div", kind, line || " "));
    }
    if (cut) paper.append(make("div", "more", `${plural(cut, "more line")}`));
  } else if (typeof file === "string" && (after !== undefined || content !== undefined)) {
    head.append(make("strong", "", basename(file)));
    const added = after ?? content;
    const meta = make("span");
    const plus = countLines(added);
    const minus = countLines(before);
    meta.textContent = minus ? `+${plus} −${minus}` : `+${plus}`;
    head.append(meta);
    diffLines(paper, before, added);
  } else if (typeof command === "string") {
    head.append(make("strong", "", card.tool || "Command"));
    paper.classList.add("code");
    paper.textContent = command;
  } else {
    head.append(make("strong", "", card.tool || "Approval"));
    paper.classList.add("summary");
    paper.textContent = card.summary || `${agent().name} is asking to continue.`;
  }
  if (Array.isArray(externalPaths) && externalPaths.length) {
    const outside = make("div", "summary", `Outside the workspace: ${externalPaths.join(", ")}`);
    paper.append(outside);
  }
  article.insertBefore(paper, collapse);
  article.insertBefore(head, paper);

  const actions = make("div", "actions");
  if (card.mac) {
    actions.append(make("p", "note", `Answer on ${place()}.`));
    inner.append(actions);
    return {};
  }
  const outside = card.sandbox === "outside_requested";
  const note = make("p", "note", outside ? "Wants to run outside the sandbox. Approve on your Mac." : "Approve on your Mac.");
  if (outside) note.dataset.outside = "";
  const deny = make("button", "pill quiet", "Deny");
  deny.type = "button";
  actions.append(note, deny);
  inner.append(actions);
  return { deny };
}

function questionCard(card, article, collapse, inner) {
  article.insertBefore(make("p", "card-question", card.text), collapse);
  const controls = [];
  if (card.mac) {
    if (card.options?.length) {
      const options = make("ul", "paper choices");
      options.append(...card.options.map(option => make("li", "", option)));
      inner.append(options);
    }
    const actions = make("div", "actions");
    actions.append(make("p", "note", `Answer on ${place()}.`));
    inner.append(actions);
    return { controls };
  }
  if (card.options?.length) {
    const options = make("div", "paper options");
    for (const option of card.options) {
      const choice = make("button", "", option);
      choice.type = "button";
      choice.dataset.answer = option;
      options.append(choice);
      controls.push(choice);
    }
    inner.append(options);
  }
  const form = make("form", "reply");
  const input = make("textarea");
  input.rows = 1;
  input.maxLength = 1000;
  input.placeholder = card.options?.length ? "Or type an answer" : "Your answer";
  input.setAttribute("aria-label", "Your answer");
  input.addEventListener("input", () => {
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
  });
  const send = make("button", "pill primary", "Send");
  send.type = "submit";
  form.append(input, send);
  inner.append(form);
  return { controls, form, input };
}

function addCard(card) {
  if (cards.has(card.id)) return;
  const owner = currentTurn();
  const article = make("article", "card");
  const collapse = make("div", "collapse");
  const inner = make("div");
  collapse.append(inner);
  article.append(collapse);

  const controller = { turn: owner, closed: false, element: article };
  const disable = flag => article.querySelectorAll("button, textarea").forEach(control => { control.disabled = flag; });
  controller.close = (text, tone = "done") => {
    if (controller.closed) return;
    controller.closed = true;
    article.dataset.closed = "";
    disable(true);
    article.querySelector(".record")?.remove();
    const record = make("p", "record");
    record.dataset.tone = tone;
    if (tone === "done") record.append(check());
    record.append(text);
    article.append(record);
  };
  controller.note = (text, tone) => {
    article.querySelector(".record")?.remove();
    if (!text) return;
    const record = make("p", "record", text);
    record.dataset.tone = tone;
    article.append(record);
  };

  const send = async reply => {
    disable(true);
    controller.note(`Sending to ${place()}…`, "muted");
    try {
      const response = await fetch("/api/answer", {
        method: "POST",
        credentials: "omit",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ id: current, card_id: card.id, reply }),
        signal: AbortSignal.timeout(8000),
      });
      const result = await response.json().catch(() => ({}));
      if (response.ok) {
        controller.close(reply.type === "deny" ? "Denied — nothing ran" : "Answered from your phone");
      } else if (response.status === 409) {
        controller.close("Already answered", "muted");
      } else {
        controller.note(result.error || `${cap(place())} could not take that answer.`, "error");
        disable(false);
      }
    } catch {
      controller.note(`Couldn't reach ${place()}. Try again.`, "error");
      disable(false);
    }
    void read();
  };

  if (card.type === "permission") {
    const { deny } = permissionCard(card, article, collapse, inner);
    deny?.addEventListener("click", () => void send({ type: "deny" }));
  } else {
    const { controls, form, input } = questionCard(card, article, collapse, inner);
    controls.forEach(choice => choice.addEventListener("click", () => void send({ type: "answer", text: choice.dataset.answer })));
    form?.addEventListener("submit", event => {
      event.preventDefault();
      const text = input.value.trim();
      if (text) void send({ type: "answer", text });
    });
  }
  owner.body.append(article);
  cards.set(card.id, controller);
}

function resolveCard(event) {
  const card = cards.get(event.id);
  if (!card) return;
  const phone = event.via === "companion";
  if (event.notApplied) card.close(`Not applied: ${event.notApplied}`, "muted");
  else if (event.allowed === true) card.close(phone ? "Approved from your phone" : "Approved on the Mac");
  else if (event.allowed === false) card.close(phone ? "Denied — nothing ran" : "Denied on the Mac", phone ? "done" : "muted");
  else card.close(phone ? "Answered from your phone" : "Answered on the Mac");
}

/* ── events ──────────────────────────────────────────────────────────── */

function render(event) {
  switch (event.type) {
    case "status":
      if (event.mode) {
        newTurn(event.ts);
        context = [event.workspace, event.mode].filter(Boolean).join(GAP);
      } else if (event.ended) {
        endTurn(currentTurn(), event);
      }
      return;
    case "title":
      // The list carries the Mac's own title; this one is for a new conversation.
      if (!list.some(item => item.id === current)) showTitle(event.text);
      return;
    case "tool": {
      const current = currentTurn();
      const item = make("li", "", event.text);
      current.steps.append(item);
      current.tools.set(event.id, { text: event.text, item });
      showWork(current);
      return;
    }
    case "tool-done": {
      const tool = turn?.tools.get(event.id);
      if (tool && event.ok === false) tool.item.dataset.failed = "";
      return;
    }
    case "permission":
    case "question":
      addCard(event);
      return;
    case "resolved":
      resolveCard(event);
      return;
    case "user": {
      if (!event.text) return;
      const current = currentTurn();
      current.head.append(make("div", "user", event.text));
      return;
    }
    case "delta":
    case "assistant": {
      let message = messages.get(event.id);
      if (!message) {
        if (!event.text) return;
        message = { element: make("div", "prose"), text: "" };
        const owner = currentTurn();
        owner.body.append(message.element);
        owner.replies.push(message);
        if (event.id) messages.set(event.id, message);
      }
      message.text = event.type === "delta" ? message.text + event.text : event.text || message.text;
      dirty.add(message);
      return;
    }
  }
}

/* ── the composer ────────────────────────────────────────────────────── */

let sending = false;
let stopping = false;
const unsent = new Map(); // conversation id ("" for a new one) → text not sent yet

/* Leaving a conversation keeps what was being written there. */
function keepUnsent() {
  if (!conversation.hidden || message.value) unsent.set(current ?? "", message.value);
}
function restoreUnsent() {
  message.value = unsent.get(current ?? "") ?? "";
}

function working() {
  return Boolean(turn && !turn.ended);
}

function fitComposer() {
  message.style.height = "auto";
  message.style.height = `${message.scrollHeight}px`;
  document.documentElement.style.setProperty("--composer", `${composer.offsetHeight}px`);
}

function noteComposer(text, tone) {
  composerNote.hidden = !text;
  composerNote.textContent = text || "";
  if (tone) composerNote.dataset.tone = tone;
  else delete composerNote.dataset.tone;
  fitComposer();
}

function updateComposer() {
  message.placeholder = draft ? `Ask ${agent().name}` : working() ? `${agent().name} is working…` : `Reply to ${agent().name}`;
  // A conversation the app runs itself is read here and continued on the Mac.
  const item = !draft && list.find(entry => entry.id === current);
  const reads = Boolean(item) && !item.reply;
  message.disabled = reads;
  sendButton.hidden = reads;
  if (reads) message.placeholder = working() ? `${agent().name} is working…` : `Continue on ${place()}`;
  const stop = working() && !draft;
  if (stop !== sendButton.hasAttribute("data-stop")) {
    sendButton.toggleAttribute("data-stop", stop);
    sendButton.setAttribute("aria-label", stop ? "Stop" : "Send");
    sendButton.querySelector("path").setAttribute("d", stop ? "M4.5 4.5h7v7h-7z" : "M8 13V3M3.5 7.5 8 3l4.5 4.5");
  }
  sendButton.disabled = stop ? stopping || !connected : sending || !message.value.trim();
}

message.addEventListener("input", () => {
  fitComposer();
  updateComposer();
  if (composerNote.dataset.tone === "error") noteComposer("");
});
message.addEventListener("keydown", event => {
  // A hardware keyboard sends on Return; Shift-Return keeps a new line.
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    composer.requestSubmit();
  }
});

async function stopTurn() {
  if (stopping || !current) return;
  const id = current;
  const stopped = turn;
  stopping = true;
  updateComposer();
  noteComposer("Stopping…");
  try {
    const response = await fetch("/api/stop", {
      method: "POST",
      credentials: "omit",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
      signal: AbortSignal.timeout(8000),
    });
    const result = await response.json().catch(() => ({}));
    if (response.status === 401 || response.status === 403) {
      forget(result.error);
      return;
    }
    if (id !== current) return;
    // Accepted: the transcript says when it stopped. 409: nothing is running
    // any more (Klide ended mid-turn), so the turn must not hold the composer.
    if (response.status === 409) {
      if (!stopped.ended) endTurn(stopped, { text: "Stopped" });
    } else if (!response.ok) {
      stopping = false;
      noteComposer(result.error || `${cap(place())} could not stop it.`, "error");
    }
  } catch {
    if (id !== current) return;
    stopping = false;
    noteComposer(`Couldn't reach ${place()}. Try again.`, "error");
  } finally {
    updateComposer();
    void read();
  }
}

composer.addEventListener("submit", async event => {
  event.preventDefault();
  // Only the button stops a turn, never Return.
  if (working() && !draft) return event.submitter === sendButton ? stopTurn() : undefined;
  const text = message.value.trim();
  if (!text || sending || working() || !(current || draft)) return;
  if (draft) return startConversation(text);
  const id = current;
  sending = true;
  updateComposer();
  noteComposer(`Sending to ${place()}…`);
  try {
    const response = await fetch("/api/send", {
      method: "POST",
      credentials: "omit",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id, text }),
      signal: AbortSignal.timeout(8000),
    });
    const result = await response.json().catch(() => ({}));
    if (response.status === 401 || response.status === 403) {
      forget(result.error);
      return;
    }
    if (!response.ok) {
      noteComposer(result.error || `${cap(place())} could not take that message.`, "error");
      return;
    }
    unsent.delete(id);
    if (id !== current) return; // another conversation is on screen by now
    message.value = "";
    noteComposer("");
    message.blur();
    jumpToLatest();
  } catch {
    noteComposer(`Couldn't reach ${place()}. Try again.`, "error");
  } finally {
    sending = false;
    fitComposer();
    updateComposer();
    void read();
  }
});

/* A new conversation takes the project, model and mode of the newest one in
   that project: the Mac's own settings, nothing chosen on the phone. */
async function startConversation(text) {
  sending = true;
  updateComposer();
  noteComposer(`Starting on ${place()}…`);
  try {
    const response = await fetch("/api/new", {
      method: "POST",
      credentials: "omit",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: draft.from, text }),
      signal: AbortSignal.timeout(8000),
    });
    const result = await response.json().catch(() => ({}));
    if (response.status === 401 || response.status === 403) {
      forget(result.error);
      return;
    }
    if (!response.ok || !result.id) {
      noteComposer(result.error || `${cap(place())} could not start that conversation.`, "error");
      return;
    }
    context = draft.project || "";
    started = { id: result.id, agent: draft.agent };
    draft = null;
    projectPicker.hidden = true;
    current = result.id;
    fresh = Date.now() + 10000;
    localStorage.setItem(OPEN, current);
    history.replaceState({ id: current }, "");
    message.value = "";
    unsent.delete("");
    noteComposer("");
    message.blur();
  } catch {
    noteComposer(`Couldn't reach ${place()}. Try again.`, "error");
  } finally {
    sending = false;
    fitComposer();
    updateComposer();
    void read();
  }
}

/* ── changes ─────────────────────────────────────────────────────────── */

function stat(add, remove) {
  const element = make("span", "stat");
  if (add != null) element.append(make("span", "add", `+${add}`));
  if (add != null && remove != null) element.append(" ");
  if (remove != null) element.append(make("span", "remove", `−${remove}`));
  return element;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

async function loadChanges() {
  const id = current;
  const at = cursor;
  if (!id) return;
  try {
    const response = await fetch(`/api/changes?id=${encodeURIComponent(id)}`, {
      cache: "no-store",
      credentials: "omit",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (id !== current) return;
    changesAt = at;
    changes = response.ok ? await response.json() : null;
  } catch {
    return;
  }
  const total = changes?.total ?? 0;
  changesRow.hidden = !total;
  if (!total) return;
  $("#changes-row-text").textContent = `${plural(total, "file")} changed`;
  $("#changes-row-stat").replaceChildren(...stat(changes.add, changes.remove).childNodes);
  if (!changesScreen.hidden) drawChanges();
}

function fileView(file) {
  const view = make("div", "file");
  const row = make("button", "file-row");
  row.type = "button";
  const path = make("span", "file-path");
  // bdi keeps "src/" reading left to right inside the right-to-left ellipsis.
  path.append(make("bdi", "", file.path));
  row.append(chevron(), path, file.large ? make("span", "stat binary", "Large") : file.add == null ? make("span", "stat binary", "Binary") : stat(file.add, file.remove));
  view.append(row);
  row.addEventListener("click", () => {
    const open = view.toggleAttribute("data-open");
    view.querySelector(".code")?.remove();
    if (!open) return;
    const paper = make("div", "code");
    const lines = (file.patch ?? "").split("\n");
    for (const line of file.patch ? lines : []) {
      const kind = line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : line.startsWith("\\") ? "more" : "same";
      const text = kind === "add" || kind === "remove" ? `${kind === "add" ? "+" : "−"} ${line.slice(1)}` : kind === "same" ? `  ${line.slice(1)}` : line;
      paper.append(make("div", kind, text));
    }
    if (!file.patch) paper.append(make("div", "more", file.large || file.add != null ? "Too large to show here." : "Not shown: a binary file."));
    else if (file.truncated) paper.append(make("div", "more", "Only the first 400 lines are shown."));
    paper.classList.add("diff");
    view.append(paper);
  });
  return view;
}

function drawChanges() {
  if (!changes) return;
  $("#changes-title").textContent = changes.project ? `Changes in ${changes.project}` : "Changes";
  $("#changes-sub").textContent = [changes.branch, where.name].filter(Boolean).join(GAP);
  $("#changes-count").textContent = plural(changes.total, "file");
  $("#changes-stat").replaceChildren(...stat(changes.add, changes.remove).childNodes);
  files.replaceChildren(...stagger(changes.files.map(fileView)));
  const note = $("#changes-note");
  const hidden = changes.total - changes.files.length;
  note.hidden = !hidden;
  note.textContent = hidden ? `${plural(hidden, "more file")} on ${where.name}.` : "";
}

function openChanges(push = true) {
  if (!changes?.total) return;
  if (push) history.pushState({ id: current, changes: true }, "");
  drawChanges();
  document.title = $("#changes-title").textContent;
  showScreen("changes", "push");
  scrollTo({ top: 0 });
  $("#changes-title").focus({ preventScroll: true });
}

changesRow.addEventListener("click", () => openChanges());
$("#changes-back").addEventListener("click", () => {
  if (history.state?.changes) history.back();
  else openConversation(current, false);
});

/* One entry per project, from its newest conversation (the list is newest first). */
function projects() {
  const seen = new Map();
  for (const item of list) {
    if (item.project && item.reply && !seen.has(item.project)) seen.set(item.project, { from: item.id, project: item.project, agent: item.agent });
  }
  return [...seen.values()];
}

function openDraft(push = true) {
  const choices = projects();
  if (!choices.length) return showChats();
  if (push) history.pushState({ draft: true }, "");
  const update = fallback => {
    keepUnsent();
    current = null;
    localStorage.removeItem(OPEN);
    reset();
    restoreUnsent();
    // Back to a draft keeps the project picked before.
    draft = choices.find(choice => choice.from === draftFrom) ?? choices[0];
    draftFrom = draft.from;
    projectPicker.replaceChildren(...choices.map(choice => {
      const option = make("option", "", choice.project);
      option.value = choice.from;
      return option;
    }));
    projectPicker.value = draft.from;
    projectPicker.hidden = choices.length < 2;
    title.textContent = "New conversation";
    document.title = title.textContent;
    showScreen("conversation", fallback ? "push" : null);
    showStatus();
    fitComposer();
    showAgent();
    scrollTo({ top: 0 });
  };
  if (!chats.hidden) morph(update);
  else update(true);
  message.focus();
}

projectPicker.addEventListener("change", () => {
  draft = projects().find(choice => choice.from === projectPicker.value) ?? draft;
  draftFrom = draft?.from ?? draftFrom;
  showStatus();
  showAgent();
});
newButton.addEventListener("click", () => openDraft());

function showStatus() {
  if (draft) {
    status.textContent = [`On ${where.name}`, draft.project].join(GAP);
    if (projects().length > 1) {
      const more = glyph("M4 6l4 4 4-4", 10);
      more.classList.add("pick");
      status.append(more);
    }
    return;
  }
  if (!connected) status.textContent = `Reconnecting to ${place()}…`;
  // "On klide-personal-vps · KIDE": where it runs, then its project.
  else status.textContent = [`On ${where.name}`, context.split(GAP)[0]].filter(Boolean).join(GAP);
}

/* ── scrolling ───────────────────────────────────────────────────────── */

function nearEnd() {
  const page = document.scrollingElement;
  return page.scrollHeight - page.scrollTop - page.clientHeight < 72;
}

function jumpToLatest(behavior = "auto") {
  window.scrollTo({ top: document.scrollingElement.scrollHeight, behavior });
  latest.hidden = true;
}

latest.addEventListener("click", () => {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  jumpToLatest(still ? "auto" : "smooth");
});
addEventListener("scroll", () => { if (nearEnd()) latest.hidden = true; }, { passive: true });

/* ── screens ─────────────────────────────────────────────────────────── */

/* A screen arrives with its direction: a conversation pushes in from the
   right, Chats returns from the left. Fades and eases, never a bounce. */
function showScreen(name, motion) {
  const next = { pairing, chats, conversation, changes: changesScreen }[name];
  const was = next.hidden;
  pairing.hidden = name !== "pairing";
  chats.hidden = name !== "chats";
  conversation.hidden = name !== "conversation";
  changesScreen.hidden = name !== "changes";
  if (was && motion) {
    next.dataset.enter = motion;
    next.addEventListener("animationend", () => delete next.dataset.enter, { once: true });
  }
}

/* Liquid Glass morph: the shared shapes (title, mark, dock) flow from one
   screen into the next. Safari 18's View Transitions; older Safari and
   Reduce Motion fall back to the directional slide. */
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const canMorph = () => typeof document.startViewTransition === "function" && !still();
function morph(update) {
  if (!canMorph()) return update(true);
  document.documentElement.dataset.morphing = "";
  const transition = document.startViewTransition(() => update(false));
  transition.finished.finally(() => {
    delete document.documentElement.dataset.morphing;
    nameRow(null);
  });
}
/* Only one element may carry a shared name: the row being opened or returned to. */
function nameRow(id) {
  lists.querySelectorAll("[style*=view-transition-name]").forEach(element => { element.style.viewTransitionName = ""; });
  const row = id && lists.querySelector(`.chat[data-id="${CSS.escape(id)}"]`);
  if (!row) return;
  row.querySelector("strong").style.viewTransitionName = "title";
  row.querySelector("img").style.viewTransitionName = "mark";
}

/* The list plays its entrance once per arrival, not on every refresh. */
function animateList() {
  lists.dataset.animate = "";
  clearTimeout(animateList.timer);
  animateList.timer = setTimeout(() => delete lists.dataset.animate, 600);
}

function showPairing(message, canPair) {
  showScreen("pairing");
  pairStatus.replaceChildren();
  if (message) pairStatus.textContent = message;
  else if (where.machine) pairStatus.textContent = `In Klide on your Mac, pick Continue on phone for a conversation on ${where.name}, then scan its code.`;
  else pairStatus.append("In Klide, open Settings › Phone, or run ", make("code", "", "klide companion serve"), ", and scan its code with the camera.");
  pairTitle.textContent = `Pair with ${place()}`;
  pairHost.textContent = canPair ? where.name : "";
  // A machine is already named in the title; a Mac's own name says which one.
  pairHost.hidden = !canPair || where.machine;
  pair.hidden = !canPair;
}

function reset() {
  transcript.replaceChildren(changesRow);
  changesRow.hidden = true;
  changes = null;
  changesAt = -1;
  messages.clear();
  dirty.clear();
  stopping = false;
  cards.clear();
  turn = null;
  cursor = 0;
  context = "";
  message.value = "";
  noteComposer("");
}

function forget(message) {
  localStorage.removeItem(STORE);
  token = null;
  list = [];
  loadList.seen = null;
  unsent.clear();
  reset();
  showPairing(message, false);
}

/* ── conversations ───────────────────────────────────────────────────── */

/* The agent on screen: the draft's, or the open conversation's. One just
   started is not listed yet and keeps the agent its draft had. */
let started = null; // { id, agent }
function agent() {
  return draft?.agent
    ?? list.find(item => item.id === current)?.agent
    ?? (started?.id === current ? started.agent : null)
    ?? { id: "", name: "the agent" };
}

/* Its mark, bare, in the ink of the theme. */
function agentMark(agent, size) {
  const picture = make("picture");
  const dark = make("source");
  const url = `/marks/${encodeURIComponent(agent.id)}`;
  dark.media = "(prefers-color-scheme: dark)";
  dark.srcset = `${url}?dark`;
  const mark = make("img");
  mark.src = url;
  mark.alt = "";
  mark.width = mark.height = size;
  picture.append(dark, mark);
  return picture;
}

/* Redrawn only when the agent changes, so a poll never makes it flicker. */
function showMark(slot, agent, size) {
  if (slot.dataset.agent === agent.id) return;
  slot.dataset.agent = agent.id;
  slot.replaceChildren(...(agent.id ? [agentMark(agent, size)] : []));
}

function showTitle(text) {
  title.textContent = text;
  document.title = text;
}

function showAgent() {
  const listed = !draft && list.find(item => item.id === current);
  if (listed) showTitle(listed.title);
  showMark($("#conversation-mark"), agent(), 20);
  updateComposer();
}

/* One row: the model's mark bare, the title, then what it is doing. */
function chatRow(item) {
  const row = make("button", "chat");
  row.type = "button";
  row.dataset.id = item.id;
  const mark = agentMark(item.agent, 22);
  const text = make("span", "chat-text");
  const top = make("span", "chat-top");
  top.append(make("strong", "", item.title || item.agent.name), make("time", "", item.working ? "" : short(item.updated)));
  const meta = make("span", "chat-meta");
  const state = make("span", "", item.waiting ? "Needs you" : item.working ? "Working" : item.agent.name);
  if (item.waiting) state.dataset.waiting = "";
  else if (item.working) state.className = "live";
  meta.append(state, make("span", "", GAP + where.name));
  text.append(top, meta);
  row.append(mark, text);
  row.addEventListener("click", () => openConversation(item.id));
  return row;
}

function group(label, items) {
  if (!items.length) return [];
  return [make("p", "group", label), ...items.map(chatRow)];
}

function stagger(children) {
  children.forEach((child, index) => child.style.setProperty("--i", Math.min(index, 8)));
  return children;
}

function drawChats() {
  const waiting = list.filter(item => item.waiting);
  $("#waiting-count").textContent = waiting.length ? ` ${waiting.length}` : "";
  tabs.forEach(button => button.setAttribute("aria-pressed", String(button.dataset.tab === tab)));
  const shown = tab === "waiting" ? waiting : list;
  if (tab === "waiting") {
    lists.replaceChildren(...stagger(shown.map(chatRow)));
  } else {
    lists.replaceChildren(...stagger([
      ...group("Needs you", waiting),
      ...group("Running", list.filter(item => item.working && !item.waiting)),
      ...group("Earlier", list.filter(item => !item.working)),
    ]));
  }
  $(".tabs").dataset.active = tab;
  newButton.hidden = !projects().length;
  chatsEmpty.hidden = shown.length > 0;
  $("#chats-empty-title").textContent = tab === "waiting" ? "Nothing needs you" : "Nothing to open yet";
  $("#empty-hint").hidden = tab === "waiting";
  // The mini-player slot: the newest run still working. One already listed
  // under Needs you is not repeated here unless nothing else runs.
  const live = list.find(item => item.working && !item.waiting) ?? list.find(item => item.working);
  if (live && running.hidden) {
    running.dataset.enter = "";
    running.addEventListener("animationend", () => delete running.dataset.enter, { once: true });
  }
  running.hidden = !live;
  if (live) {
    $("#running-title").textContent = live.title || live.agent.name;
    showMark($("#running-mark"), live.agent, 18);
    $("#running-where").textContent = GAP + where.name;
    $("#running-state").textContent = live.waiting ? "Needs you" : "Working";
    $("#running-state").toggleAttribute("data-waiting", live.waiting);
    running.onclick = () => openConversation(live.id);
  }
}

function short(ms) {
  if (!ms) return "";
  const minutes = Math.round((Date.now() - ms) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  if (hours < 48) return "Yesterday";
  return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

async function loadList() {
  try {
    const response = await fetch("/api/conversations", {
      cache: "no-store",
      credentials: "omit",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    const result = await response.json();
    if (response.status === 401 || response.status === 403) {
      forget(result.error);
      return false;
    }
    if (!response.ok) return false;
    // The rows say the same until something changes or a minute passes: a
    // redraw under a finger would lose the tap.
    const seen = `${Math.floor(Date.now() / 60000)}${JSON.stringify(result.conversations)}`;
    if (seen !== loadList.seen) {
      loadList.seen = seen;
      list = result.conversations;
      drawChats();
    }
    if (!conversation.hidden) showAgent();
    return true;
  } catch {
    return false;
  }
}

function showChats(motion = "back", animate = true) {
  clearTimeout(retry);
  draft = null;
  projectPicker.hidden = true;
  const arriving = chats.hidden;
  const update = fallback => {
    showScreen("chats", fallback && animate ? motion : null);
    document.title = "Klide";
    if (arriving && fallback && animate) animateList();
    drawChats();
    if (!fallback) nameRow(current);
  };
  if (arriving && !conversation.hidden && animate && motion === "back") morph(update);
  else update(true);
  void loadList();
}

/* Opening pushes a history entry, so Safari's back swipe returns to Chats. */
function openConversation(id, push = true, animate = true) {
  if (!id) return showChats();
  if (push) history.pushState({ id }, "");
  draft = null;
  projectPicker.hidden = true;
  const update = fallback => {
    if (id !== current || !cursor) {
      keepUnsent();
      current = id;
      localStorage.setItem(OPEN, id);
      reset();
      restoreUnsent();
      const item = list.find(entry => entry.id === id);
      title.textContent = item?.title || "Conversation";
    }
    document.title = title.textContent;
    showScreen("conversation", fallback && animate ? "push" : null);
    showAgent();
    fitComposer();
    scrollTo({ top: 0 });
    // Here, not after morph(): a view transition runs this a frame later, and
    // read() skips a hidden conversation, so its poll never started.
    void read();
  };
  if (!chats.hidden && animate) {
    nameRow(id);
    morph(update);
  } else update(true);
  title.focus({ preventScroll: true });
}

async function start() {
  await loadList();
  if (!token) return;
  const state = history.state;
  if (state?.id && list.some(item => item.id === state.id)) openConversation(state.id, false);
  else { animateList(); drawChats(); showChats("rise"); }
}

back.addEventListener("click", () => {
  if (history.state?.id || history.state?.draft) history.back();
  else showChats();
});
addEventListener("popstate", event => {
  if (!token || code) return;
  // An edge swipe already animated the page: don't play a second motion.
  const animate = !event.hasUAVisualTransition;
  if (history.state?.changes && history.state.id === current && changes?.total) openChanges(false);
  else if (history.state?.draft) openDraft(false);
  else if (history.state?.id) openConversation(history.state.id, false, animate);
  else showChats("back", animate);
});

/* Liquid Glass on scroll: going down, the tab bar minimizes to its active tab
   and the running strip joins its row; going up, it opens again. In a
   conversation the title pill drops its subtitle. */
let lastY = scrollY;
addEventListener("scroll", () => {
  const y = scrollY;
  const down = y > lastY + 4;
  const up = y < lastY - 4;
  if (down && y > 24) document.documentElement.dataset.compact = "";
  else if (up || y <= 24) delete document.documentElement.dataset.compact;
  if (down || up) lastY = y;
}, { passive: true });
tabs.forEach(button => button.addEventListener("click", () => {
  if (tab === button.dataset.tab) return;
  tab = button.dataset.tab;
  animateList();
  drawChats();
  scrollTo({ top: 0 });
}));

/* ── where it runs ────────────────────────────────────────────────────── */

function confirmLine() {
  return where.machine ? "It keeps working while your Mac sleeps." : "Confirm this is your Mac.";
}

function cap(text) { return text.charAt(0).toUpperCase() + text.slice(1); }

function showWhere() {
  $("#chats-where").textContent = where.machine ? `On ${where.name}, keeps working while your Mac sleeps` : `On ${where.name}`;
  $("#empty-hint").textContent = where.machine
    ? `Move a conversation to ${where.name} in Klide, then pick Continue on phone.`
    : "Start a conversation in Klide on your Mac. It shows up here.";
  if (!pairing.hidden) showPairing(code ? confirmLine() : "", Boolean(code));
  if (!conversation.hidden && current) showStatus();
  if (!chats.hidden) drawChats();
}

async function loadWhere() {
  try {
    const response = await fetch("/api/host", { cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(8000) });
    if (!response.ok) return;
    const host = await response.json();
    if (typeof host.name === "string" && host.name) where.name = host.name;
    where.machine = host.machine === true;
  } catch {
    // The address's own name stands in.
  }
  showWhere();
}

/* ── the transcript poll ─────────────────────────────────────────────── */

async function read() {
  if (!token || !current || reading || document.hidden || conversation.hidden) return;
  clearTimeout(retry);
  reading = true;
  try {
    let more;
    do {
      const reading_id = current;
      const response = await fetch(`/api/run?id=${encodeURIComponent(current)}&from=${cursor}`, {
        cache: "no-store",
        credentials: "omit",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      });
      const page = await response.json();
      if (response.status === 401 || response.status === 403) {
        forget(page.error);
        return;
      }
      if (reading_id !== current) return; // switched while this page was in flight
      if (response.status === 404 && Date.now() < fresh) {
        status.textContent = `Starting on ${where.name}…`;
        return; // a new conversation shows up once its first turn is written
      }
      if (response.status === 404) {
        // The Mac no longer holds it: fall back to what it does hold.
        showChats();
        return;
      }
      if (!response.ok) {
        connected = false;
        status.textContent = page.error;
        return;
      }
      connected = true;
      const editing = document.activeElement?.matches(".card textarea, #message");
      const follow = nearEnd() && !editing;
      // One malformed event must not stall the stream or replay the page.
      for (const event of page.events) {
        try { render(event); } catch (error) { console.error("companion event", event.type, error); }
      }
      drawReplies();
      cursor = page.next;
      more = page.more;
      // Its process died mid-turn: nothing will write the end.
      if (!more && page.live === false && turn && !turn.ended) endTurn(turn, { text: "Interrupted" });
      transcript.append(changesRow);
      showStatus();
      updateComposer();
      if (page.events.length) {
        if (follow) jumpToLatest();
        else if (!nearEnd()) latest.hidden = false;
      }
    } while (more && !document.hidden);
    // Between turns, and only when the transcript moved: what the project holds now.
    if (!working() && changesAt !== cursor) void loadChanges();
  } catch {
    connected = false;
    showStatus();
  } finally {
    reading = false;
    // A finished turn is quiet until the next one starts: poll slower.
    if (token && current && !conversation.hidden) retry = setTimeout(read, (turn && !turn.ended) || Date.now() < fresh ? 1500 : 4000);
  }
}

showWhere();
void loadWhere();

if (code) {
  showPairing(confirmLine(), true);
  pair.addEventListener("click", async () => {
    pair.disabled = true;
    try {
      const response = await fetch("/api/pair", {
        method: "POST",
        credentials: "omit",
        headers: { Authorization: `Pair ${code}` },
        signal: AbortSignal.timeout(8000),
      });
      const result = await response.json();
      if (!response.ok) {
        showPairing(result.error, response.status !== 401);
        return;
      }
      token = result.token;
      localStorage.setItem(STORE, token);
      code = null;
      showChats("rise");
      $("#chats-title").focus({ preventScroll: true });
      void start();
    } catch {
      pairStatus.textContent = `Couldn't reach ${place()}. Try again.`;
    } finally {
      pair.disabled = false;
    }
  });
} else if (token) {
  showScreen("chats");
  void start();
} else {
  showPairing("", false);
}

document.addEventListener("visibilitychange", () => {
  if (code || document.hidden || !token) return;
  void loadList();
  void read();
});
// Chats stays current while it is on screen; a conversation polls its own transcript.
setInterval(() => { if (token && !document.hidden && !code && !chats.hidden) void loadList(); }, 5000);
setInterval(() => { if (token && !document.hidden && !code && chats.hidden) void loadList(); }, 15000);
