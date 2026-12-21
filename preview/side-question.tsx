// The /btw side pane, drawn by the real AiPanel with a mocked backend.
//   npx vite --port 1431  →  /preview/side-question.html?theme=klide-dark&w=1080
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
  id: "preview-main", title: "/goal fix a typo", createdAt: now, updatedAt: now,
  provider: (params.get("provider") ?? "openrouter") as ProviderId, model: MODEL,
  msgs: [
    { role: "user", content: "/goal fix a typo" },
    { role: "assistant", content: "I'll take a look at the workspace first to see what there is to fix.\n\nThe request is one line, so let me find an actual typo before committing to anything." },
  ],
};

function Preview() {
  const [conversation, setConversation] = useState<any>(params.has("empty") ? null : resume);
  const [provider, setProvider] = useState<ProviderId>(resume.provider);
  const [model, setModel] = useState(MODEL);
  const [models, setModels] = useState<string[]>([MODEL]);
  return (
    <div className="klide-focus-main" style={{ width: Number(params.get("w") ?? 1080), height: Number(params.get("h") ?? 760), margin: 20, border: "1px solid var(--border)", borderRadius: 20, overflow: "hidden", display: "flex" }}>
      <AiPanel fill visible width={360} panelId="preview" variant="focus" workspaceRoot="/fixture" workspaceBranch="main"
        provider={provider} onProviderChange={setProvider} model={model} onModelChange={setModel}
        availableModels={models} onAvailableModelsChange={setModels} requireDiffReview stopAfterRejection={false} skills={[]}
        resumeConversation={conversation} onResumeConsumed={() => setConversation(null)} />
    </div>
  );
}
ReactDOM.createRoot(document.getElementById("root")!).render(<Preview />);
