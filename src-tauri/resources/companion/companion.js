"use strict";

const status = document.querySelector("#status");
const pair = document.querySelector("#pair");
const transcript = document.querySelector("#transcript");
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
        }
        return;
      }
      page.events.forEach(render);
      cursor = page.next;
      more = page.more;
      finished = page.done;
      status.textContent = finished && currentStatus === "Running" ? "Turn ended" : currentStatus;
    } while (more && !document.hidden);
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
