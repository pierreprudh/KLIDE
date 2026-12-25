// The real App under mocked IPC, seeded into Focus with two projects, so the
// Workspace style and the Classic ⇄ Workspace switch can be seen without Tauri.
// ?style=classic|workspace  ?theme=<id>
// ?states=1 opens five tabs: one works, one waits on you, one finished and one failed unseen;
// two have an open pull request, one a merged one.
import ReactDOM from "react-dom/client";
import { mockIPC } from "@tauri-apps/api/mocks";
import "@fontsource/monaspace-neon/400.css";
import "../src/styles/tokens.css";

const params = new URLSearchParams(location.search);
const HOME = "/Users/pierre.prudhomme/Code";
const KIDE = `${HOME}/KIDE`, SITE = `${HOME}/klide-site`, COMP = `${HOME}/klide-companion`;
const now = Date.now(), m = 60e3, h = 60 * m;
const RUNS = [
  ["k1", KIDE, "Workspace view", "claude-code", "claude-opus-4-6", 1 * m],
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
const msgsFor = (title: string) => N ? Array.from({ length: N }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: i ? body(i, title) : title })) : [{ role: "user", content: title }];
localStorage.clear();
localStorage.setItem("klide-conversations", JSON.stringify(RUNS.map(([id, cwd, title, provider, model, ago]) => ({
  id, title, cwd, provider, model, msgs: msgsFor(title), createdAt: now - ago - h, updatedAt: now - ago,
}))));
localStorage.setItem("klide.recentFolders", JSON.stringify([KIDE, SITE, COMP]));
localStorage.setItem("klide.lastRoot", KIDE);
localStorage.setItem("klide-restore-project", "true");
localStorage.setItem("klide-focus-mode", "true");
localStorage.setItem("klide-focus-style", params.get("style") ?? "workspace");
localStorage.setItem("klide-workspace-projects", JSON.stringify([KIDE, SITE, COMP]));
if (params.get("theme")) { localStorage.setItem("klide-theme", params.get("theme")!); localStorage.setItem("klide-auto-theme", "false"); }

const states = params.has("states");
if (states) {
  localStorage.setItem("klide.workspaceStrip.open", JSON.stringify(RUNS.map(([id]) => id)));
}

mockIPC((command) => {
  if (command === "app_user_info") return { username: "Pierre", hostname: "MacBook-Pro" };
  if (states && command === "agent_run_status") return { status: "running" };
  if (states && command === "run_outcomes") {
    const pr = (prNumber: number, state: string) => ({ prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, state });
    return { k1: [pr(936, "open"), pr(930, "merged")], k2: [pr(934, "merged")], c1: [pr(12, "open")] };
  }
  if (command.includes("listen")) return 1;
  if (/list|custom|models|skills|search|recent|sessions/.test(command)) return [];
  return null;
}, { shouldMockEvents: states });

const { default: App } = await import("../src/App");
ReactDOM.createRoot(document.getElementById("root")!).render(<App />);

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
