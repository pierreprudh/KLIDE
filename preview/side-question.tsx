// The /btw side pane, drawn by the real AiPanel with a mocked backend.
//   npx vite --port 1431  →  /preview/side-question.html?theme=dark&w=1080
//   answered = the pane reopens on a saved answer
//   w = canvas width; provider = openrouter | auto | ollama …
import { useState } from "react";
import ReactDOM from "react-dom/client";
import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/700.css";
import "@fontsource/monaspace-neon/400.css";
import "../src/styles/tokens.css";
import { AiPanel } from "../src/components/AiPanel";
import type { ProviderId } from "../src/agent/types";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "klide-light";
const MODEL = "deepseek/deepseek-v4.1-flash";
(window as any).__TAURI_INTERNALS__ = {
  invoke: async (cmd: string) => {
    if (cmd === "ai_provider_models") return [MODEL];
    if (cmd === "machines_list") return [{ id: "box", label: "klide-box", sshHost: "klide-box" }];
    if (/reference|artifact|document/.test(cmd)) return { references: [], documents: [], messages: [] };
    if (/list|sessions|runs|models|meta|tools|load/.test(cmd)) return [];
    return null;
  },
  transformCallback: () => 0,
  metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
};

if (params.has("size")) localStorage.setItem("klide.btw.size", params.get("size")!);
const now = Date.now();
const resume = {
  id: "preview-main", cwd: "/fixture", branch: "codex/night-shift-mac-900", title: "/goal fix a typo", createdAt: now, updatedAt: now,
  provider: (params.get("provider") ?? "openrouter") as ProviderId, model: MODEL,
  msgs: [
    { role: "user", content: "/goal fix a typo" },
    { role: "assistant", content: "I'll take a look at the workspace first to see what there is to fix.\n\nThe request is one line, so let me find an actual typo before committing to anything." },
  ],
};

if (params.has("answered")) {
  localStorage.setItem("klide.panelSession.btw-preview-main", JSON.stringify({ convoId: "preview-side", workspaceRoot: "/fixture", provider: "openrouter" }));
  localStorage.setItem("klide-conversations", JSON.stringify([resume, {
    id: "preview-side", sideQuestionOf: "preview-main", title: "What is going on?", createdAt: now, updatedAt: now,
    provider: "openrouter", model: MODEL, cwd: "/fixture",
    msgs: [
      { role: "user", content: "What is going on in the other conversation?" },
      { role: "assistant", content: "It is a single request waiting on the main agent for a full git status report.\n\nFor reference, what that report would currently say:\n\n- Branch: `codex/night-shift-mac-900`\n- Modified, unstaged: `TODO.md`, `src/App.tsx`, `src/agent/providerMenu.test.ts`, `src/components/LibraryModal.tsx`\n- Nothing staged, no untracked files shown.\n\nIf you meant a different conversation, tell me which one and I'll look at it.",
        meta: { promptTokens: 7700, tokens: 714, exact: true, cacheReadTokens: 7170, tps: 299, modelMs: 2900, ttftMs: 500 } },
    ],
  }]));
} else localStorage.removeItem("klide-conversations");

function Preview() {
  const [conversation, setConversation] = useState<any>(params.has("empty") ? null : resume);
  const [provider, setProvider] = useState<ProviderId>(resume.provider);
  const [model, setModel] = useState(MODEL);
  const [models, setModels] = useState<string[]>([MODEL]);
  return (
    <div className="klide-focus-main" style={{ width: Number(params.get("w") ?? 1080), height: Number(params.get("h") ?? 760), margin: 20, border: "1px solid var(--border)", borderRadius: 20, overflow: "hidden", display: "flex" }}>
      <AiPanel fill visible width={360} panelId="preview" variant="focus" workspaceRoot="/fixture" workspaceBranch="codex/night-shift-mac-900"
        provider={provider} onProviderChange={setProvider} model={model} onModelChange={setModel}
        availableModels={models} onAvailableModelsChange={setModels} requireDiffReview onRequireDiffReviewChange={() => {}} stopAfterRejection={false} skills={[]}
        resumeConversation={conversation} onResumeConsumed={() => setConversation(null)} />
    </div>
  );
}
ReactDOM.createRoot(document.getElementById("root")!).render(<Preview />);
