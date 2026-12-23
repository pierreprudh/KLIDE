// The AI panel on a short conversation, for the turns that do not start in its
// composer. `?first=1` hands over a first message, as Focus does; `?server=down`
// puts the thread on Ollama with a server that will not start.
import { mockIPC } from "@tauri-apps/api/mocks";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/styles/tokens.css";
import type { AgentEvent, StartAgentRunInput } from "../src/agent/types";
import type { Conversation } from "../src/components/ai/types";

const params = new URLSearchParams(location.search);
const down = params.get("server") === "down";
const provider = down ? "ollama" : "openai";
const model = "fixture-model";
const started: StartAgentRunInput[] = [];
Object.assign(window, { __turns: started });

mockIPC((command, args) => {
  const payload = (args ?? {}) as Record<string, any>;
  switch (command) {
    case "ai_provider_models": return [model];
    case "ai_provider_key_status": return { hasKey: true, source: "env" };
    case "ai_model_capabilities": return { contextWindow: 128000, maxOutputTokens: 4096, supportsTools: true, supportsVision: true, reasoningLevels: [], priceClass: { kind: "unknown" }, maker: "open-ai" };
    case "ai_local_server_status": case "ai_local_server_start": return !down;
    case "path_exists": return false;
    case "read_text_file": return "";
    case "agent_run_status": return { status: null, fromSeq: null };
    case "coordination_snapshot": return { schemaVersion: 1, nextSeq: 0, runs: [], envelopes: [], results: [] };
    case "ai_count_tokens": return { tokens: 4, exact: false };
    case "git_status": return { branch: "main", files: [] };
    case "app_user_info": return { username: "fixture", hostname: "fixture" };
    case "ai_model_pricing": case "ai_sight_eyes": case "github_current_user": return null;
    case "shared_notes_read": return { revision: 0, sets: [] };
    case "agent_start_run": {
      const { request, onEvent } = payload;
      started.push(structuredClone(request));
      const ts = Date.now();
      const events: AgentEvent[] = [
        { type: "assistant_message", runId: request.runId, messageId: "a", content: [{ type: "text", text: `Answer ${started.length}` }], ts },
        { type: "run_result", runId: request.runId, result: { status: "done" }, ts },
      ] as AgentEvent[];
      setTimeout(() => events.forEach((event) => onEvent.onmessage(event)), 0);
      return { runId: request.runId };
    }
    default: return [];
  }
}, { shouldMockEvents: true });

const conversation: Conversation = {
  id: "turn-origins", title: "Turn origins", renamed: true, provider, model, cwd: "/fixture", updatedAt: Date.now(),
  msgs: [
    { role: "user", content: "check the diff", subagent: "reviewer", attachments: [{ path: "notes.md", content: "notes" }] },
    { role: "assistant", content: "The diff looks fine." },
  ],
};
localStorage.clear();
localStorage.setItem("klide.provider", provider);
if (!params.has("first")) localStorage.setItem("klide-conversations", JSON.stringify([conversation]));

const { AiPanel } = await import("../src/components/AiPanel");
function Fixture() {
  const [first, setFirst] = useState(params.has("first") ? "Explain this project" : null);
  return (
    <main style={{ height: "100dvh", color: "var(--fg)", background: "var(--bg)", fontFamily: "var(--font-ui)", display: "flex", flexDirection: "column" }}>
      <AiPanel
        workspaceRoot="/fixture" visible width={900} fill variant="focus" panelId="turn-origins"
        initialConversationId={params.has("first") ? undefined : conversation.id}
        initialMessage={first} onInitialMessageConsumed={() => setFirst(null)}
        provider={provider} model={model} onModelChange={() => {}} availableModels={[model]} onAvailableModelsChange={() => {}}
        harnessSettings={{ toolOverrides: { run_command: false }, runCostCapUsd: 2 }}
        requireDiffReview onRequireDiffReviewChange={() => {}} stopAfterRejection skills={[]}
      />
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
