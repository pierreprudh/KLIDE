// Klide Design mode — the picker that runs inside the framed page.
// Served by design_canvas.rs, which replaces the token below per canvas. It
// reports what the pointer is over and what was clicked, and does what Klide
// asks: a live style or text edit, a report of what is on screen for an agent,
// or one action the user approved. Every message carries the token; messages
// without it are ignored in both directions.
(() => {
  if (window.top === window || window.__klideDesign) return;
  window.__klideDesign = true;
  const TOKEN = "__KLIDE_TOKEN__";
  // The page works as usual until Klide asks for a design tool.
  let tool = "use";
  const ids = new WeakMap();
  const byId = new Map();
  let nextId = 1;
  let watched = [];

  const post = (msg) => parent.postMessage({ klideDesign: TOKEN, ...msg }, "*");
  const idOf = (el) => {
    let id = ids.get(el);
    if (!id) { id = nextId++; ids.set(el, id); byId.set(id, new WeakRef(el)); }
    return id;
  };
  const get = (id) => byId.get(id)?.deref() ?? null;
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };

  // The React component that rendered an element, read from the dev build.
  function componentOf(el) {
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
    let fiber = key ? el[key] : null;
    const names = [];
    while (fiber && names.length < 2) {
      const t = fiber.type;
      const name = typeof t === "function" ? t.displayName || t.name : t && typeof t === "object" ? t.displayName || (t.render && t.render.name) : null;
      if (name && /^[A-Z]/.test(name) && names[0] !== name) names.push(name);
      fiber = fiber.return;
    }
    return names.reverse().join(" › ") || "";
  }
  function describe(el) {
    const aria = el.getAttribute("aria-label");
    const text = (el.textContent || "").trim().replace(/\s+/g, " ");
    const hint = aria || (text ? `“${text.slice(0, 32)}${text.length > 32 ? "…" : ""}”` : "");
    return `${el.tagName.toLowerCase()}${hint ? " " + hint : ""}`;
  }
  const leafText = (el) => (el.children.length === 0 && (el.textContent || "").trim() ? el.textContent : null);
  function readStyle(el) {
    const s = getComputedStyle(el);
    return { paddingTop: s.paddingTop, paddingRight: s.paddingRight, gap: s.gap === "normal" ? "0px" : s.gap, fontSize: s.fontSize, fontWeight: s.fontWeight, color: s.color, backgroundColor: s.backgroundColor, borderRadius: s.borderTopLeftRadius };
  }
  // Tokens the page defines, resolved, so Klide can offer the page's own scale.
  function tokens() {
    const out = {};
    const root = getComputedStyle(document.documentElement);
    for (const sheet of Array.from(document.styleSheets)) {
      let rules;
      try { rules = sheet.cssRules; } catch { continue; }
      for (const rule of Array.from(rules || [])) {
        if (!rule.style || !/^:root/.test(rule.selectorText || "")) continue;
        for (const name of Array.from(rule.style)) if (name.startsWith("--") && !(name in out)) out[name] = root.getPropertyValue(name).trim();
      }
    }
    return out;
  }
  const facts = (el) => ({ id: idOf(el), component: componentOf(el), where: describe(el), style: readStyle(el), text: leafText(el), rect: box(el) });
  const targetOf = (e) => (e.target instanceof Element ? e.target : null);
  const editable = (el) => el && el.closest && el.closest("input, textarea, select, [contenteditable]");

  const cursor = document.createElement("style");
  const setTool = (next) => {
    tool = next;
    cursor.textContent = tool === "use" ? "" : `*, *::before, *::after { cursor: ${tool === "comment" ? "crosshair" : "default"} !important; }`;
    if (!cursor.isConnected) (document.head || document.documentElement).appendChild(cursor);
    if (tool === "use") post({ type: "hover", rect: null });
  };

  // What went wrong since this page loaded, for the report. An error leaves the
  // list only with the page: an old one is not a fixed one. Never a request or
  // response body, a query string, an object from the console or a stack.
  const PROBLEMS = 24;
  const problems = new Map();
  let moreProblems = false;
  const clean = (text) => String(text).slice(0, 400).replace(/\s+/g, " ")
    .replace(/https?:\/\/[^\s]+/gi, "[url]")
    .replace(/(bearer\s+|(?:password|token|key|secret)\s*[:=]\s*)\S+/gi, "$1[redacted]")
    .replace(/[\w-]{32,}/g, "[redacted]").slice(0, 160);
  const problem = (kind, text) => {
    const message = clean(text), key = `${kind} ${message}`;
    const known = problems.get(key);
    if (known) { known.at = Date.now(); known.times++; }
    else if (problems.size < PROBLEMS) problems.set(key, { kind, message, at: Date.now(), times: 1 });
    else moreProblems = true;
  };
  window.addEventListener("error", (e) => {
    if (e.target === window) problem("runtime", e.message || "Script error");
    else if (e.target instanceof Element) problem("resource", `${e.target.localName} failed to load`);
  }, true);
  window.addEventListener("unhandledrejection", () => problem("runtime", "Unhandled promise rejection"));
  const logError = console.error;
  console.error = function (...args) {
    problem("console", typeof args[0] === "string" ? args[0] : "console.error");
    return logError.apply(console, args);
  };
  const network = (kind, status, address) => {
    let path = "";
    try { const url = new URL(address); path = url.origin === location.origin ? ` ${url.pathname}` : " external address"; } catch { /* Unknown address. */ }
    problem("network", `${kind} ${status}${path}`);
  };
  const fetchPage = window.fetch;
  window.fetch = async function (...args) {
    try {
      const response = await fetchPage.apply(this, args);
      if (response.status >= 400) network("fetch", response.status, response.url);
      return response;
    } catch (error) {
      // Cancelled on purpose: a search typed over, a view left.
      if (!(args[1]?.signal ?? args[0]?.signal)?.aborted && error?.name !== "AbortError") network("fetch", "failed");
      throw error;
    }
  };
  // `error` and `timeout` are failures; `abort` is the app changing its mind.
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    const ends = {
      load: () => { if (this.status >= 400) network("xhr", this.status, this.responseURL); },
      error: () => network("xhr", "failed"),
      timeout: () => network("xhr", "timed out"),
    };
    const stop = () => { for (const [type, on] of Object.entries(ends)) this.removeEventListener(type, on); };
    for (const [type, on] of Object.entries(ends)) this.addEventListener(type, on);
    this.addEventListener("loadend", stop, { once: true });
    try { return send.apply(this, args); }
    catch (error) { stop(); throw error; }
  };
  if (window.PerformanceObserver?.supportedEntryTypes?.includes("resource")) {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.responseStatus >= 400 && !["fetch", "xmlhttprequest"].includes(entry.initiatorType)) network(entry.initiatorType, entry.responseStatus, entry.name);
      }
    }).observe({ type: "resource", buffered: true });
  }

  // What an agent may click or fill: named by the last report only, and checked
  // again when it acts. Nothing in or around a private field.
  const targets = new Map();
  const PRIVATE = 'input[type=password],input[type=file],[data-private],[data-klide-private],[autocomplete*="cc-" i],[autocomplete*="password" i],[autocomplete*="one-time-code" i]';
  const CLICKS = "button,summary,[role=button],[role=tab],[role=menuitem],[role=switch],input[type=checkbox],input[type=radio],input[type=button],input[type=submit]";
  const field = (el) => el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement;
  function actionFor(el) {
    if (!(el instanceof HTMLElement) || el.matches(":disabled") || el.querySelector(PRIVATE)
      || el.closest(`${PRIVATE}, [inert], [aria-disabled=true], [aria-hidden=true], [contenteditable]`)) return;
    if (field(el) && !el.readOnly && /^(text|search|email|tel|url|number|textarea)$/.test(el.type)) {
      const names = [el.name, el.id, el.placeholder, el.autocomplete, el.getAttribute("aria-label")].join(" ");
      return /pass(word)?|secret|token|credit|card|otp|api.?key/i.test(names) ? undefined : "fill";
    }
    if (el instanceof HTMLAnchorElement) {
      if (!el.hasAttribute("href") || el.origin !== location.origin || el.hasAttribute("download") || el.hasAttribute("ping") || (el.target && el.target !== "_self")) return;
    } else if (!el.matches(CLICKS)) return;
    if (el.form && el.type === "submit") {
      const url = new URL(el.getAttribute("formaction") || el.form.action, location.href);
      if (url.origin !== location.origin || !["", "_self"].includes(el.formTarget || el.form.target) || el.form.querySelector(PRIVATE)) return;
    }
    return "click";
  }
  function labelOf(el) {
    const label = el.labels?.[0];
    const named = label && !label.closest(PRIVATE) && !label.querySelector(PRIVATE) ? label.innerText : "";
    return clean(el.getAttribute("aria-label") || named || el.placeholder || (field(el) ? el.name : el.innerText) || el.title || "").slice(0, 64);
  }
  function reachable(el) {
    if (!el.isConnected || el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return false;
    const r = el.getBoundingClientRect();
    const x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2, y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
    return r.width > 0 && r.height > 0 && el.contains(document.elementFromPoint(x, y));
  }
  // The thing the user said yes to. If any of it changed, the yes is void.
  const signature = (el) => [location.href, labelOf(el), el.type, el.href, el.formAction, el.form?.action, el.checked, el.getAttribute("aria-pressed")].join("\n");
  function offer(el, action) {
    const target = Array.from(crypto.getRandomValues(new Uint8Array(8)), (n) => n.toString(16).padStart(2, "0")).join("");
    targets.set(target, { el, action, was: signature(el) });
    return { target, action, label: labelOf(el), ...(typeof el.checked === "boolean" ? { checked: el.checked } : {}), ...(el.hasAttribute("aria-pressed") ? { pressed: el.getAttribute("aria-pressed") } : {}) };
  }
  /** Do one approved action. Throws when the page is no longer what was approved. */
  function act(a) {
    const known = targets.get(a.target);
    targets.clear();
    if (a.action === "scroll") return window.scrollBy({ top: a.deltaY, behavior: "instant" });
    if (a.action === "navigate") {
      const url = new URL(a.path, location.origin);
      if (url.origin !== location.origin) throw new Error("another site");
      // Going to the page it is on loads it again, also when only the # differs.
      if (url.pathname + url.search === location.pathname + location.search) { history.replaceState(history.state, "", url); return location.reload(); }
      return location.assign(url);
    }
    const el = known?.el;
    if (!el || known.action !== a.action || actionFor(el) !== a.action || !reachable(el) || known.was !== signature(el)) throw new Error("changed");
    if (a.action === "click") {
      if (tool !== "use") throw new Error("designing");
      return el.click();
    }
    // The prototype's setter, so a controlled React input sees the change.
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, a.value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  const SEEN = "header,main,footer,nav,section,article,h1,h2,h3,button,a,p,img,svg,[role],li,table,canvas,summary,strong,input,textarea";
  /** What is on screen, measured: no field values, nothing marked private. */
  function look(selection) {
    targets.clear();
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) return false;
      const s = getComputedStyle(el);
      return s.visibility === "visible" && s.opacity !== "0";
    };
    const measure = (el) => {
      const r = box(el);
      const label = el.getAttribute("aria-label") || (el.childElementCount === 0 && el instanceof HTMLElement ? el.innerText : "");
      return { tag: el.localName, label: clean(label || "").slice(0, 64), rect: Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Math.round(v)])),
        ...(r.x < -1 || r.x + r.w > innerWidth + 1 ? { outsideWidth: true } : {}),
        ...(el.scrollWidth > el.clientWidth + 1 && ["hidden", "clip"].includes(getComputedStyle(el).overflowX) ? { clipped: true } : {}) };
    };
    const omit = `${PRIVATE}, input, textarea, select, [contenteditable]`;
    const elements = [];
    let scanned = 0, partial = false;
    for (const el of document.querySelectorAll(SEEN)) {
      if (++scanned > 600 || elements.length >= 40) { partial = true; break; }
      if (!visible(el)) continue;
      const action = actionFor(el);
      if (action && reachable(el)) elements.push({ ...measure(el), ...offer(el, action) });
      else if (!el.closest(omit)) elements.push(measure(el));
    }
    const picked = get(selection);
    return {
      path: clean(location.pathname), privateVisible: [...document.querySelectorAll(PRIVATE)].some(visible),
      viewport: { width: innerWidth, height: innerHeight, scrollX: Math.round(scrollX), scrollY: Math.round(scrollY), overflowX: Math.max(0, document.documentElement.scrollWidth - innerWidth) },
      selected: picked?.isConnected && !picked.closest(omit) && visible(picked) ? { ...measure(picked), component: clean(componentOf(picked)), style: readStyle(picked) } : null,
      elements, ...(partial ? { partial } : {}), errors: [...problems.values()], ...(moreProblems ? { moreErrors: true } : {}),
    };
  }

  let frame = 0;
  const sendRects = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      post({ type: "rects", rects: watched.map((id) => { const el = get(id); return { id, rect: el && el.isConnected ? box(el) : null }; }) });
    });
  };

  document.addEventListener("mousemove", (e) => {
    if (tool === "use") return;
    const el = targetOf(e);
    post({ type: "hover", rect: el ? box(el) : null });
  }, true);
  document.addEventListener("mouseleave", () => post({ type: "hover", rect: null }), true);
  for (const type of ["click", "mousedown", "mouseup", "pointerdown", "pointerup", "dblclick", "auxclick"]) {
    document.addEventListener(type, (e) => {
      if (tool === "use") return;
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      const el = targetOf(e);
      if (type === "click" && el) post({ type: "pick", tool, element: facts(el) });
    }, true);
  }
  document.addEventListener("scroll", () => { post({ type: "scrolling" }); sendRects(); }, true);
  window.addEventListener("resize", sendRects);
  document.addEventListener("keydown", (e) => {
    // Klide's own shortcut for this pane: it must also work from inside it.
    if (e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey && e.code === "KeyB") { e.preventDefault(); post({ type: "hide" }); return; }
    if (editable(e.target) && tool === "use") return;
    if (["Escape", "v", "c", "u"].includes(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (editable(e.target)) return;
      post({ type: "key", key: e.key });
    }
  }, true);
  new ResizeObserver(sendRects).observe(document.documentElement);

  window.addEventListener("message", (e) => {
    const m = e.data;
    if (e.source !== parent || !m || m.klideDesign !== TOKEN) return;
    const port = e.ports[0];
    if (m.type === "act" && port) {
      let done = true;
      try { act(m.action); } catch { done = false; }
      port.postMessage({ done });
      return;
    }
    if (m.type === "look" && port) { requestAnimationFrame(() => port.postMessage({ report: look(m.selection) })); return; }
    if (m.type === "tool") setTool(m.tool);
    if (m.type === "watch") { watched = m.ids; sendRects(); }
    if (m.type === "set" || m.type === "unset") {
      const el = get(m.id);
      if (!el) return;
      if (m.prop === "text") el.textContent = m.type === "set" ? m.value : m.from;
      else if (m.type === "set") el.style.setProperty(m.prop, m.value);
      else el.style.removeProperty(m.prop);
      post({ type: "facts", element: facts(el) });
      sendRects();
    }
  });

  // A client-side router changes the address and title without loading a page.
  // Looking now and then leaves the app's own history functions untouched.
  const page = () => ({ url: location.href, title: document.title });
  let last = page();
  setInterval(() => { const now = page(); if (now.url !== last.url || now.title !== last.title) { last = now; post({ type: "route", ...now }); } }, 400);

  const ready = () => { setTool(tool); post({ type: "ready", ...page(), tokens: tokens() }); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready, { once: true });
  else ready();
  // The page's icon, as data: Klide's own window may not load it from here.
  async function icon() {
    let found = null;
    try {
      const link = document.querySelector('link[rel~="icon"]');
      const file = link && await (await fetchPage.call(window, link.href)).blob();
      if (file && file.type.startsWith("image/") && file.size < 65536) {
        found = await new Promise((done) => { const r = new FileReader(); r.onload = () => done(r.result); r.onerror = () => done(null); r.readAsDataURL(file); });
      }
    } catch { /* Klide shows its own mark instead. */ }
    post({ type: "icon", icon: found });
  }
  window.addEventListener("load", () => { post({ type: "tokens", tokens: tokens() }); void icon(); }, { once: true });
})();
