// The real App under mocked IPC, seeded into Focus with two projects, so the
// Workspace style and the Classic ⇄ Workspace switch can be seen without Tauri.
// ?style=classic|workspace  ?theme=<id>
// ?states=1 opens five tabs: one works, one waits on you, one finished and one failed unseen;
// two have an open pull request, one a merged one.
// ?readme shows the made-up projects of the README pictures (readmeScene.ts); ?group=projects|agent sorts the sidebar.
// ?ide opens the editor view.
// ?pr=draft|open|conflict|merged|error gives the first conversation a pull request (pullRequestScene.ts).
// ?corner fills the right column of every conversation: a plan, a GitHub watcher, a result and a drawing. ?corner=passed finishes the checks and the plan; ?corner=failed fails a check.
import { StrictMode } from "react";
import ReactDOM from "react-dom/client";
import { mockIPC } from "@tauri-apps/api/mocks";
import "@fontsource/monaspace-neon/400.css";
import "../src/styles/tokens.css";
import { COMPANION, KLIDE, README_RUNS, readmeCommand, SITE as README_SITE } from "./readmeScene";
import { PR_URL, pullRequestCommand } from "./pullRequestScene";

const params = new URLSearchParams(location.search);
const agentPreview = params.get("preview") === "agent";
const readme = params.has("readme");
const HOME = "/Users/pierre.prudhomme/Code";
const KIDE = readme ? KLIDE : params.get("preview") === "localhost" ? `${HOME}/Fieldwork` : `${HOME}/KIDE`, SITE = readme ? README_SITE : `${HOME}/klide-site`, COMP = readme ? COMPANION : `${HOME}/klide-companion`;
const now = Date.now(), m = 60e3, h = 60 * m;
const RUNS = readme ? README_RUNS : [
  ["k1", KIDE, "Workspace view", agentPreview ? "anthropic" : "claude-code", "claude-opus-4-6", 1 * m],
  ["k2", KIDE, "Vibe thinking levels", "codex", "gpt-5.4", 4 * m],
  ["k3", KIDE, "Usage stats", "anthropic", "claude-sonnet-4-6", 1 * h],
  ["k4", KIDE, "Release notes", "vibe", "devstral", 6 * m],
  ["s1", SITE, "Changelog 0.7.2", "opencode", "openrouter/qwen3-coder", 2 * m],
  ["c1", COMP, "Pairing QR screen", "claude-code", "claude-sonnet-4-6", 12 * m],
] as const;
// ?msgs=N gives every conversation N turns of prose + code, to measure switching on real-sized threads.
const N = Number(params.get("msgs") ?? 0);
const body = (i: number, t: string) => i % 2 === 0
  ? `Question ${i}: why does the strip shrink here?`
  : `Answer ${i} in ${t}. The cap is fitted by **bisection**, then eased.\n\n\`\`\`ts\nconst fit = (lo: number, hi: number) => (lo + hi) / 2; // ${i}\nexport function step(i: number) { return i + 1; }\n\`\`\`\n\n- one point\n- another point with \`code\`\n`;
const pr = params.get("pr");
const msgsFor = (title: string) => pr && title === "Workspace view" ? [
  { role: "user", content: "Fix the analytics chart on phones. I want to see the whole week without scrolling." },
  { role: "assistant", content: "The chart had a fixed minimum width of 600 pixels, so a phone cut off the last three days. It now scales with the page, and the weekday labels keep their size." },
  { role: "user", content: "Looks good, open the PR." },
  { role: "assistant", content: `[PR #936, Fit the weekly chart on small screens](${PR_URL}) is open.\n\n- Two commits, three files changed\n- One layout check is still running` },
] : params.has("preview") ? [
  { role: "user", content: "Build a responsive overview for the analytics page." },
  { role: "assistant", content: "The overview is ready. Try switching the chart between visitors and page views, then check the layout at phone width." },
] : corner ? [
  { role: "user", content: "Split the login check out of App.tsx and open a pull request." },
  { role: "assistant", content: "The login check has its own file now, and the pull request is open. App.tsx only asks whether someone is signed in.\n\nThe order of the checks did not change: a saved session first, then the Keychain, then the sign-in window. A session that expired while the Mac slept is refreshed once before the window opens.\n\n```svg\n<svg viewBox=\"0 0 680 120\" xmlns=\"http://www.w3.org/2000/svg\" font-family=\"var(--font-ui)\" font-size=\"14\"><rect x=\"10\" y=\"25\" width=\"190\" height=\"70\" rx=\"8\" fill=\"var(--viz-surface)\" stroke=\"var(--viz-line)\"/><text x=\"105\" y=\"65\" text-anchor=\"middle\" fill=\"var(--viz-ink)\">Saved session</text><rect x=\"245\" y=\"25\" width=\"190\" height=\"70\" rx=\"8\" fill=\"var(--viz-surface)\" stroke=\"var(--viz-line)\"/><text x=\"340\" y=\"65\" text-anchor=\"middle\" fill=\"var(--viz-ink)\">Keychain</text><rect x=\"480\" y=\"25\" width=\"190\" height=\"70\" rx=\"8\" fill=\"var(--viz-surface)\" stroke=\"var(--viz-line)\"/><text x=\"575\" y=\"65\" text-anchor=\"middle\" fill=\"var(--viz-ink)\">Sign-in window</text><path d=\"M200 60 H245 M435 60 H480\" stroke=\"var(--viz-line)\" fill=\"none\"/></svg>\n```\n" },
] : N ? Array.from({ length: N }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: i ? body(i, title) : title })) : [{ role: "user", content: title }];
// ?result=1 ends every conversation with a run's result, for the corner it goes to.
const corner = params.has("corner"), passed = params.get("corner") === "passed", failed = params.get("corner") === "failed";
const result = params.has("result") || corner ? [{ role: "system", content: "", completion: {
  runId: "r1", completedAt: now, outcome: "Done", files: corner ? ["src/App.tsx", "src/auth.ts"] : ["src/App.tsx", "src/chart.css"], commands: [{ id: "t", label: "npm test", status: "passed" }], warnings: [],
} }] : [];
localStorage.clear();
localStorage.setItem("klide-conversations", JSON.stringify(RUNS.map(([id, cwd, title, provider, model, ago]) => ({
  id, title, cwd, provider, model, msgs: [...msgsFor(title), ...result], createdAt: now - ago - h, updatedAt: now - ago,
}))));
localStorage.setItem("klide.recentFolders", JSON.stringify([KIDE, SITE, COMP]));
if (readme) { localStorage.setItem("klide.provider", "claude-code"); localStorage.setItem("klide.model.claude-code", "claude-opus-5-5"); }
if (params.has("group")) localStorage.setItem("klide-rail-conversation-view", params.get("group")!);
localStorage.setItem("klide.lastRoot", KIDE);
localStorage.setItem("klide-restore-project", "true");
localStorage.setItem("klide-focus-mode", String(!params.has("ide")));
localStorage.setItem("klide-focus-style", params.get("style") ?? "workspace");
localStorage.setItem("klide-workspace-projects", JSON.stringify([KIDE, SITE, COMP]));
if (params.get("theme")) { localStorage.setItem("klide-theme", params.get("theme")!); localStorage.setItem("klide-auto-theme", "false"); }

const states = params.has("states");
if (states) {
  localStorage.setItem("klide.workspaceStrip.open", JSON.stringify(RUNS.map(([id]) => id)));
}

const managed = params.has("managed");
let running = false;
let asked = 0;
Object.defineProperty(window, "fixtureAsked", { get: () => asked });
// ?server=1 has the project's app running, ?server=0 starts without it.
let online = params.get("server") !== "0";
let crashed = false;
window.addEventListener("fixture-server-crash", () => { running = false; crashed = true; });
const sample = location.origin + "/preview/preview-sample.html";
window.addEventListener("fixture-server-offline", () => { online = false; });
window.addEventListener("fixture-server-online", () => { online = true; });
mockIPC((command, args) => {
  const scene = readme ? readmeCommand(command, args as Record<string, unknown>) : undefined;
  if (scene !== undefined) return scene;
  const pull = pr ? pullRequestCommand(pr, command, (args ?? {}) as Record<string, unknown>) : undefined;
  if (pull !== undefined) return pull;
  if (agentPreview && (args as { runId?: string })?.runId === "k1") {
    if (command === "agent_run_status") return { status: "running", fromSeq: 0 };
    if (command === "agent_read_run") return [];
  }
  if (command === "agent_preview_asking") { asked++; return !document.body.dataset.runStopped; }
  if (command === "agent_preview_claim") return !document.body.dataset.cancelled;
  if (command === "agent_preview_reply") { document.body.dataset.inspection = (args as { answer: string }).answer; return null; }
  if (command === "preview_snapshot") return document.body.dataset.sampleJpeg ?? null;
  if (params.has("preview") || params.has("server")) {
    if (managed && command === "read_text_file" && String((args as { path: string }).path).endsWith("package.json")) return '{"scripts":{"dev":"vite"}}';
    if (command === "design_dev_run") {
      if ((args as { command: string }).command !== "npm run dev" || running) throw new Error("Unexpected server launch");
      // The macOS dialog's answer.
      running = params.get("managed") !== "deny";
      crashed = false;
      return running;
    }
    if (command === "design_dev_stop") running = false;
    if (command === "design_dev_status") return crashed
      ? { running: false, command: "npm run dev", url: null, tail: "vite v7.3.8\nerror when starting dev server:\nError: Port 5173 is already in use\n    at Server.onError (vite/dist/node/chunks/node.js:23045:18)", exitCode: 1 }
      : { running, command: running ? "npm run dev" : null, url: running && params.get("managed") !== "slow" ? sample : null, tail: running ? "VITE v7.3.8  building the first page" : "", exitCode: null };
    if (command === "design_canvas_alive") return online;
    if (command === "design_canvas_candidates") return {
      project: params.has("several") ? ["http://localhost:5173/", "http://localhost:6006/"] : online && (!managed || (running && params.get("managed") !== "slow")) ? [sample] : [],
      other: params.has("others") ? ["http://localhost:8080/", "http://localhost:3001/"] : [],
    };
    if (command === "design_canvas_open") {
      const { url } = args as { url: string };
      return { origin: location.origin, url: params.has("several") ? sample + (url.includes(":6006") ? "?storybook" : "") : url, token: "__KLIDE_TOKEN__" };
    }
  }
  if (corner) {
    if (command === "read_text_file" && String((args as { path: string }).path).includes(".agents/todos/")) return JSON.stringify({ next_id: 5, todos: [
      ["Read how App.tsx signs in", true], ["Move the check to src/auth.ts", true], ["Test an expired session", true], ["Open the pull request", passed],
    ].map(([text, done], i) => ({ id: String(i + 1), text, done, created_at: now - 9 * m, updated_at: now - (6 - i) * m })), events: [] });
    if (command === "agent_list_observers") return [{ id: "sh1", command: "gh run watch 1", githubWatch: { runId: 1, repo: null }, status: { state: "running" }, startedMs: now - 2 * m, endedMs: null, notifyOnExit: true }];
    if (command === "agent_observer_github") return { runId: 1, attempt: 1, url: "https://github.com/o/r/actions/runs/1", status: passed || failed ? "completed" : "in_progress", conclusion: passed ? "success" : failed ? "failure" : null, headSha: "abc", prHeadSha: "abc", prNumber: 120, prUrl: "https://github.com/o/r/pull/120", prState: passed ? "merged" : "open", repo: "o/r", localRepo: "o/r", cwd: KIDE, jobs: [{ name: "Frontend", status: "completed", conclusion: "success" }, { name: failed ? "Rust (macos-latest, release)" : "Rust", status: passed || failed ? "completed" : "in_progress", conclusion: passed ? "success" : failed ? "failure" : null }] };
    if (command === "agent_list_checkpoints") return [["src/App.tsx", "a\nb\nc\nd\n", "a\nb\nx\n"], ["src/auth.ts", "", "one\ntwo\nthree\nfour\nfive\n"]].map(([path, oldContent, newContent], i) => ({ toolCallId: `t${i}`, path, oldContent, newContent, isCreate: !oldContent, workspaceRoot: KIDE, ts: now }));
  }
  if (command === "agent_run_document_references" || command === "agent_worker_statuses") return [];
  if (command === "app_user_info") return { username: "Pierre", hostname: "MacBook-Pro" };
  if (states && command === "agent_run_status") return { status: "running" };
  if (states && command === "run_outcomes") {
    const pr = (prNumber: number, state: string) => ({ prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, state });
    return { k1: [pr(936, "open"), pr(930, "merged")], k2: [pr(934, "merged")], c1: [pr(12, "open")] };
  }
  if (command.includes("listen")) return 1;
  if (/list|custom|models|skills|search|recent|sessions/.test(command)) return [];
  return null;
}, { shouldMockEvents: states || agentPreview });

const { default: App } = await import("../src/App");
ReactDOM.createRoot(document.getElementById("root")!).render(agentPreview ? <StrictMode><App /></StrictMode> : <App />);

// The real path for each state: a worker reports, a run asks, a followed run ends.
if (states) {
  const { applyWorkerStatus } = await import("../src/workerStatus");
  const { markNeedsYou } = await import("../src/runAttention");
  const { emit } = await import("@tauri-apps/api/event");
  const { getKlideConvos, publishKlideConvo } = await import("../src/klideConvos");
  setTimeout(() => {
    const k2 = getKlideConvos().find((c) => c.id === "k2");
    if (k2) publishKlideConvo({ ...k2, status: "running" });
    const k4 = getKlideConvos().find((c) => c.id === "k4");
    if (k4) publishKlideConvo({ ...k4, status: "running" });
  }, 800);
  setTimeout(() => {
    for (const id of ["k3"]) applyWorkerStatus({ parentId: id, runId: `w-${id}`, label: "Worker", role: "worker", state: "working" });
    markNeedsYou("c1", "c1", true);
    void emit("agent-run:k2", { seq: 1, event: { type: "run_result", runId: "k2", result: { status: "done" }, ts: Date.now() } });
    void emit("agent-run:k4", { seq: 1, event: { type: "run_error", runId: "k4", error: { code: "provider_unavailable", message: "Unavailable" }, ts: Date.now() } });
  }, 2500);
}

// Open the example conversation and real preview panel once for design reviews.
if (params.has("preview")) {
  let selected = false;
  const observer = new MutationObserver(() => {
    const button = document.querySelector<HTMLButtonElement>('button[aria-label="App preview"]');
    if (button) {
      observer.disconnect();
      if (!agentPreview) requestAnimationFrame(() => button.click());
      else {
        // The real controller follows a live Run. Never click the Preview button here.
        button.dataset.agentFixture = "ready";
        // What a live `preview_inspect` ({ verification, screenshot }) or `preview_act` asks. The reply lands on <body>.
        let seq = 2;
        window.addEventListener("fixture-inspect", async event => {
          const { action, screenshot, verification } = ((event as CustomEvent).detail ?? {}) as { action?: Record<string, unknown>; screenshot?: boolean; verification?: string };
          const { emit } = await import("@tauri-apps/api/event");
          const call = { runId: "k1", toolCallId: `inspect-${seq}`, ts: Date.now() };
          await emit("agent-run:k1", { seq: seq++, event: { ...call, type: "tool_call_started", input: {}, summary: "App preview",
            name: action ? "preview_act" : "preview_inspect", capability: action ? "act_preview" : "inspect_preview" } });
          await emit("agent-run:k1", { seq: seq++, event: { ...call, type: "tool_progress", message: "Waiting for the preview…",
            previewInspection: { workspaceRoot: KIDE, requestId: call.toolCallId, screenshot: !action && screenshot !== false, action, verification } } });
        });
        window.addEventListener("fixture-preview-request", async () => {
          const { emit } = await import("@tauri-apps/api/event");
          const call = { runId: "k1", toolCallId: "open", ts: Date.now() };
          await emit("agent-run:k1", { seq: 0, event: {
            ...call, type: "tool_call_started", name: "preview_open", capability: "open_preview", input: {}, summary: "Open app preview",
          } });
          await emit("agent-run:k1", { seq: 1, event: {
            ...call, type: "tool_call_finished", result: { ok: true, content: "Requested Preview", metadata: { openPreview: { url: managed ? null : sample + "?view=traffic" } } },
          } });
        });
      }
    } else if (!selected) {
      const row = Array.from(document.querySelectorAll<HTMLElement>("button, span, div")).find(el => el.childElementCount === 0 && el.textContent === "Workspace view");
      if (row) { selected = true; row.click(); }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  setTimeout(() => observer.disconnect(), 10000);
}
