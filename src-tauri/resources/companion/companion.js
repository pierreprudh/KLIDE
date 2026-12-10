"use strict";

const pairing = document.querySelector("#pairing");
const pair = document.querySelector("#pair");
const pairHost = document.querySelector("#pair-host");
const pairStatus = document.querySelector("#pair-status");
const conversation = document.querySelector("#conversation");
const title = document.querySelector("#conversation-title");
const turnContext = document.querySelector("#turn-context");
const status = document.querySelector("#status");
const transcript = document.querySelector("#transcript");
const requests = document.querySelector("#requests");
const replyStatus = document.querySelector("#reply-status");
const latest = document.querySelector("#latest");
const pending = new Map();
const cards = new Map();
const messages = new Map();
let cursor = 0;
let reading = false;
let finished = false;
let currentStatus = "";
let retry;
let token = sessionStorage.getItem("klide-device");
let code = new URLSearchParams(location.hash.slice(1)).get("pair");
if (location.hash) history.replaceState(null, "", "/");

function render(event) {
  if (event.type === "permission" || event.type === "question") {
    pending.set(event.id, event);
    return;
  }
  if (event.type === "resolved") {
    pending.delete(event.id);
    if (cards.has(event.id)) showReplyStatus(event.via === "companion" ? "Answered from iPhone." : "Answered on the Mac.");
    return;
  }
  if (event.type === "status") {
    currentStatus = event.text;
    if (event.mode) {
      turnContext.textContent = [event.workspace, event.mode].filter(Boolean).join(" · ");
      turnContext.hidden = false;
    }
    return;
  }
  if (event.type === "title") {
    title.textContent = event.text;
    return;
  }
  const user = event.type === "user";
  let paragraph = messages.get(event.id);
  if (!paragraph) {
    if (!event.text) return;
    const article = make("article");
    article.className = user ? "message message-user" : "message";
    article.setAttribute("aria-label", user ? "You" : "Claude Code");
    paragraph = make("p");
    article.append(paragraph);
    transcript.append(article);
    if (event.id) messages.set(event.id, paragraph);
  }
  if (event.type === "delta") paragraph.append(event.text);
  else if (event.text) paragraph.textContent = event.text;
}

function make(tag, text) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  return element;
}

function showReplyStatus(text) {
  replyStatus.textContent = text;
  replyStatus.hidden = !text;
}

async function submit(card, reply, form) {
  const controls = [...form.elements];
  controls.forEach(control => { control.disabled = true; });
  let settled = false;
  showReplyStatus("Sending to your Mac…");
  try {
    const response = await fetch("/api/answer", {
      method: "POST",
      credentials: "omit",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ card_id: card.id, reply }),
      signal: AbortSignal.timeout(8000),
    });
    const result = await response.json();
    settled = response.ok || response.status === 409;
    if (settled) {
      pending.delete(card.id);
    }
    showReplyStatus(response.ok ? (reply.type === "deny" ? "Request denied." : "Answer sent.") : result.error);
    void read();
  } catch {
    showReplyStatus("Delivery could not be confirmed. Refreshing the card…");
    void read();
  } finally {
    if (!settled) controls.forEach(control => { control.disabled = false; });
  }
}

function button(label, type = "button", emphasis = "quiet") {
  const control = make("button", label);
  control.type = type;
  control.className = `pill ${emphasis}`;
  return control;
}

function requestCard(card) {
  const article = make("article");
  article.className = "card";
  const form = make("form");
  if (card.type === "permission") {
    const { command, externalPaths, ...details } = card.details ?? {};
    article.append(make("h2", typeof command === "string" ? "Command approval" : "Approval requested"));
    const outside = card.sandbox === "outside_requested";
    if (outside) article.classList.add("card-outside");
    const sandbox = make("p", outside
      ? "Claude Code requests execution outside the sandbox. Approve on your Mac."
      : "Sandbox status unverified. Approve on your Mac.");
    sandbox.className = "sandbox-note";
    article.append(sandbox);
    if (typeof command === "string") {
      const preview = make("pre", command);
      preview.className = "command";
      article.append(preview);
    } else {
      article.append(make("p", card.summary));
    }
    if (Array.isArray(externalPaths) && externalPaths.length) {
      article.append(make("p", `Outside the workspace: ${externalPaths.join(", ")}`));
    }
    if (Object.keys(details).length) {
      const disclosure = make("details");
      disclosure.className = "action-details";
      disclosure.append(make("summary", "Action details"), make("pre", JSON.stringify(details, null, 2)));
      article.append(disclosure);
    }
    const actions = make("div");
    actions.className = "actions";
    const deny = button("Deny");
    deny.addEventListener("click", () => void submit(card, { type: "deny" }, form));
    actions.append(deny);
    form.append(actions);
  } else {
    form.className = "question-form";
    article.append(make("h2", card.text));
    const input = make("textarea");
    input.setAttribute("aria-label", "Your answer");
    input.placeholder = "Your answer";
    input.rows = 2;
    input.maxLength = 1000;
    input.required = true;
    if (card.options.length) {
      const options = make("div");
      options.className = "options";
      const choices = card.options.map(option => {
        const control = button(option);
        const update = () => control.setAttribute("aria-pressed", String(input.value === option));
        control.addEventListener("click", () => {
          input.value = option;
          choices.forEach(refresh => refresh());
        });
        options.append(control);
        return update;
      });
      input.addEventListener("input", () => choices.forEach(refresh => refresh()));
      choices.forEach(refresh => refresh());
      form.append(options);
    }
    form.append(input, button("Send answer", "submit", "primary"));
    form.addEventListener("submit", event => {
      event.preventDefault();
      const text = input.value.trim();
      if (text) void submit(card, { type: "answer", text }, form);
    });
  }
  article.append(form);
  return article;
}

function syncCards() {
  for (const [id, element] of cards) {
    if (!pending.has(id)) {
      cards.delete(id);
      element.inert = true;
      element.dataset.state = "settled";
      const retire = () => element.remove();
      const timer = setTimeout(retire, 200);
      element.addEventListener("animationend", event => {
        if (event.animationName !== "surface-out") return;
        clearTimeout(timer);
        retire();
      });
    }
  }
  for (const [id, card] of pending) {
    if (!cards.has(id)) {
      const element = requestCard(card);
      cards.set(id, element);
      requests.append(element);
    }
  }
}

function nearEnd() {
  const page = document.scrollingElement;
  return page.scrollHeight - page.scrollTop - page.clientHeight < 72;
}

function jumpToLatest(behavior = "auto") {
  window.scrollTo({ top: document.scrollingElement.scrollHeight, behavior });
  latest.hidden = true;
}

latest.addEventListener("click", () => {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  jumpToLatest(reduced ? "auto" : "smooth");
});
window.addEventListener("scroll", () => {
  if (nearEnd()) latest.hidden = true;
}, { passive: true });

function showPairing(message, canPair) {
  pairing.hidden = false;
  conversation.hidden = true;
  pairStatus.textContent = message;
  pairHost.textContent = canPair ? location.hostname : "";
  pairHost.hidden = !canPair;
  pair.hidden = !canPair;
}

function showConversation() {
  pairing.hidden = true;
  conversation.hidden = false;
}

async function read() {
  if (!token || reading || finished || document.hidden) return;
  clearTimeout(retry);
  reading = true;
  try {
    let more;
    do {
      const response = await fetch(`/api/run?from=${cursor}`, {
        cache: "no-store",
        credentials: "omit",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      });
      const page = await response.json();
      if (!response.ok) {
        status.textContent = page.error;
        finished = [401, 403, 410].includes(response.status);
        if (finished) {
          pending.clear();
          syncCards();
        }
        if (response.status === 401 || response.status === 403) {
          sessionStorage.removeItem("klide-device");
          token = null;
          transcript.replaceChildren();
          showPairing(page.error, false);
        }
        return;
      }
      const editing = document.activeElement?.matches(".question-form textarea");
      const follow = nearEnd() && !editing;
      page.events.forEach(render);
      cursor = page.next;
      more = page.more;
      finished = page.done;
      status.textContent = finished && currentStatus === "Running" ? "Turn ended" : currentStatus;
      if (finished) pending.clear();
      if (!more || finished) syncCards();
      if (page.events.length) {
        if (follow) jumpToLatest();
        else if (!nearEnd()) latest.hidden = false;
      }
    } while (more && !document.hidden);
  } catch {
    status.textContent = "Reconnecting to your Mac…";
  } finally {
    reading = false;
    if (!finished) retry = setTimeout(read, 2000);
  }
}

if (code) {
  showPairing("Confirm this Mac to open its Claude Code conversation.", true);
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
      sessionStorage.setItem("klide-device", token);
      code = null;
      showConversation();
      title.focus({ preventScroll: true });
      void read();
    } catch {
      pairStatus.textContent = "Could not connect to your Mac. Try again.";
    } finally {
      pair.disabled = false;
    }
  });
} else if (token) {
  showConversation();
  void read();
}

document.addEventListener("visibilitychange", () => {
  if (!code && !document.hidden) void read();
});
