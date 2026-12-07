// The real App under mocked IPC, seeded into Focus with two projects, so the
// Workspace style and the Classic ⇄ Workspace switch can be seen without Tauri.
// ?style=classic|workspace  ?theme=<id>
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

mockIPC((command) => {
  if (command === "app_user_info") return { username: "Pierre", hostname: "MacBook-Pro" };
  if (command.includes("listen")) return 1;
  if (/list|custom|models|skills|search|recent|sessions/.test(command)) return [];
  return null;
});

const { default: App } = await import("../src/App");
ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
