"use strict";

const status = document.querySelector("#status");
const pair = document.querySelector("#pair");
const transcript = document.querySelector("#transcript");
const requests = document.querySelector("#requests");
const replyStatus = document.querySelector("#reply-status");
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
    return;
  }
  let paragraph = messages.get(event.id);
  if (!paragraph) {
    if (!event.text) return;
    const article = document.createElement("article");
    const label = document.createElement("strong");
    label.textContent = event.type === "user" ? "You" : "Claude Code";
    paragraph = document.createElement("p");
    article.append(label, paragraph);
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
    if (response.ok || response.status === 409) {
      pending.delete(card.id);
      syncCards();
    }
    showReplyStatus(response.ok ? "Answer sent." : result.error);
    void read();
  } catch {
    showReplyStatus("Delivery could not be confirmed. Refreshing the card…");
    void read();
  } finally {
    controls.forEach(control => { control.disabled = false; });
  }
}

function button(label, type = "button") {
  const control = make("button", label);
  control.type = type;
  return control;
}

function requestCard(card) {
  const article = make("article");
  article.className = "card";
  const form = make("form");
  const actions = make("div");
  actions.className = "actions";
  if (card.type === "permission") {
    article.append(make("h2", "Approval requested"), make("p", card.summary));
    const sandbox = card.sandbox === "outside_requested"
      ? "Claude Code requests execution outside the sandbox."
      : "Sandbox status unverified.";
    article.append(make("p", `${sandbox} Approve on your Mac.`));
    article.append(make("pre", JSON.stringify(card.details, null, 2)));
    const deny = button("Deny");
    deny.addEventListener("click", () => void submit(card, { type: "deny" }, form));
    actions.append(deny);
    form.append(actions);
  } else {
    article.append(make("h2", "Claude Code has a question"), make("p", card.text));
    const input = make("textarea");
    input.setAttribute("aria-label", "Your answer");
    input.rows = 3;
    input.maxLength = 1000;
    input.required = true;
    for (const option of card.options) {
      const control = button(option);
      control.addEventListener("click", () => { input.value = option; input.focus(); });
      actions.append(control);
    }
    form.append(actions, input, button("Send answer", "submit"));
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
      element.remove();
      cards.delete(id);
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

async function read() {
  if (reading || finished || document.hidden) return;
  clearTimeout(retry);
  reading = true;
  try {
    let more;
    do {
      const response = await fetch(`/api/run?from=${cursor}`, {
        cache: "no-store",
        credentials: "omit",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(8000),
      });
      const page = await response.json();
      if (!response.ok) {
        status.textContent = page.error;
        finished = [401, 403, 410].includes(response.status);
        if (response.status === 401 || response.status === 403) {
          sessionStorage.removeItem("klide-device");
          token = null;
          transcript.replaceChildren();
          pending.clear();
          syncCards();
        }
        return;
      }
      page.events.forEach(render);
      cursor = page.next;
      more = page.more;
      finished = page.done;
      status.textContent = finished && currentStatus === "Running" ? "Turn ended" : currentStatus;
    } while (more && !document.hidden);
    if (finished) pending.clear();
    if (!more || finished) syncCards();
  } catch {
    status.textContent = "Reconnecting to your Mac…";
  } finally {
    reading = false;
    if (!finished) retry = setTimeout(read, 2000);
  }
}

if (code) {
  status.textContent = "Pair with the Claude Code run on your Mac.";
  pair.hidden = false;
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
        status.textContent = result.error;
        pair.hidden = response.status === 401;
        return;
      }
      token = result.token;
      sessionStorage.setItem("klide-device", token);
      code = null;
      pair.hidden = true;
      status.textContent = "Connected";
      void read();
    } catch {
      status.textContent = "Could not connect to your Mac. Try again.";
    } finally {
      pair.disabled = false;
    }
  });
} else {
  void read();
}

document.addEventListener("visibilitychange", () => {
  if (!code && !document.hidden) void read();
});
