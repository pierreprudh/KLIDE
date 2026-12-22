// The review queue over made-up features, without launching Tauri.
//   /preview/review-queue.html   ?theme=sage-garden-dark   ?empty
import { useState } from "react";
import ReactDOM from "react-dom/client";
import "../src/styles/tokens.css";
import { ReviewQueue } from "../src/components/ReviewQueue";
import type { ReviewFeature } from "../src/reviewQueue";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "klide-light";
const minutes = (n: number) => Date.now() - n * 60_000;
const checks = (over: Record<string, string> = {}) =>
  ["Frontend tests and build", "Rust tests", "Review"].map(name => ({ name, state: over[name] ?? "SUCCESS" }));

const FEATURES: ReviewFeature[] = [
  { id: "tabs", number: 201, title: "Tabs show their close button after a second", provider: "claude-code", running: false, isDraft: false, updatedAtMs: minutes(42),
    summary: ["Resting on any Workspace tab for a second shows its ×.", "A quick click still opens the conversation, so nothing closes by accident."],
    additions: 33, deletions: 11, files: ["src/components/workspace/WorkspaceStrip.tsx", "src/workspaceStrip.test.ts", "CHANGELOG.md"], checks: checks(), mergeable: "MERGEABLE" },
  { id: "context", number: 202, title: "The chat sees the open file and its errors", provider: "claude-code", running: false, isDraft: false, updatedAtMs: minutes(25),
    summary: ["The open file, selected lines and visible errors travel with your message.", "× leaves them out before you send.", "⌘L adds the selection to the chat."],
    additions: 687, deletions: 7, files: ["src/App.tsx", "src/components/AiPanel.tsx", "src/editorContext.ts", "src/editorContext.test.ts", "CHANGELOG.md"], checks: checks(), mergeable: "MERGEABLE" },
  { id: "nav", number: 203, title: "Back and forward beside the sidebar button", provider: "codex", running: false, isDraft: false, updatedAtMs: minutes(18),
    summary: ["Two arrows step through the places you visited.", "They fade when there is nowhere to go."],
    additions: 142, deletions: 20, files: ["src/App.tsx", "src/navigationHistory.ts", "src/navigationHistory.test.ts"], checks: checks({ "Frontend tests and build": "FAILURE" }), mergeable: "MERGEABLE" },
  { id: "sandbox", number: 204, title: "Codex runs sandboxed on a Linux machine", provider: "opencode", running: false, isDraft: false, updatedAtMs: minutes(6),
    summary: ["Codex gets its own settings folder and login on the machine.", "Files outside the project are read-only."],
    additions: 96, deletions: 14, files: ["src-tauri/src/delegate/sandbox.rs"], checks: checks({ Review: "IN_PROGRESS" }), mergeable: "MERGEABLE" },
  { id: "phone", number: null, title: "Reply to Kit from the phone", provider: "claude-code", running: true, isDraft: false, updatedAtMs: minutes(1),
    summary: ["Kit’s conversations accept a reply from the phone."],
    additions: 210, deletions: 35, files: ["src-tauri/src/companion.rs"], checks: [], mergeable: "UNKNOWN" },
];

function Shot() {
  return <svg viewBox="0 0 640 128" role="img" aria-label="Sample picture of the tab strip with a close button" style={{ display: "block", width: "100%", border: "1px solid var(--border)", borderRadius: 12, boxSizing: "border-box", background: "var(--bg)" }}>
    <g fontFamily="var(--font-ui)" fontSize="13" fill="var(--fg-subtle)">
      <rect x="28" y="40" width="184" height="48" rx="12" fill="var(--bg-panel)" stroke="var(--border)" />
      <text x="46" y="69" fill="var(--fg-strong)">Fix the login test</text><text x="190" y="69">×</text>
      <text x="244" y="69">Night shift recap</text><text x="396" y="69">Library layout</text>
    </g>
  </svg>;
}

function Preview() {
  const [features, setFeatures] = useState(params.has("empty") ? [] : FEATURES);
  return <div style={{ height: "100vh", display: "flex" }}>
    <ReviewQueue features={features}
      renderShot={feature => feature.id === "tabs" ? <Shot /> : null}
      onMerge={done => setFeatures(list => list.filter(f => f.id !== done.id))}
      onSendBack={(sent, note) => setFeatures(list => list.map(f => f.id === sent.id ? { ...f, running: true, summary: [`You asked: ${note}`, ...f.summary] } : f))}
      onOpenDiff={() => {}} onOpenConversation={() => {}} />
  </div>;
}

ReactDOM.createRoot(document.getElementById("root")!).render(<Preview />);
