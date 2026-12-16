// Throwaway page for the workspace-feed heads-up line (a pushed collision),
// between a user turn and the next "Worked for" row. Not part of the app.
//
//   npx vite --port 1431  →  http://localhost:1431/preview/heads-up.html?theme=dark
import ReactDOM from "react-dom/client";
import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/700.css";
import "@fontsource/monaspace-neon/400.css";
import "../src/styles/tokens.css";
import { FoldLine, foldLineStyle, HeadsUpRow } from "../src/components/ai/ChatMessage";
import { conversationMark } from "../src/modelIdentity";

const THEME = new URLSearchParams(location.search).get("theme") ?? "klide-light";
document.documentElement.dataset.theme = THEME;

// The peer index reads the stored conversations: seed the ones the lines name.
localStorage.setItem("klide-conversations", JSON.stringify([
  { id: "run_cc", title: "add a line to feedtest.md", provider: "claude-code", model: "default", msgs: [], updatedAt: 1 },
  { id: "run_codex", title: "rename the session helpers", provider: "codex", model: "default", msgs: [], updatedAt: 1 },
  { id: "run_kit", title: "fix the login redirect", provider: "openrouter", model: "deepseek/deepseek-v4.1-flash", msgs: [], updatedAt: 1 },
]));

function WorkedFor({ label }: { label: string }) {
  const mark = conversationMark("deepseek/deepseek-v4.1-flash", "openrouter", 15);
  return (
    <div style={{ display: "flex", gap: 10, margin: "8px 0" }}>
      <span style={{ width: 22, height: 22, display: "grid", placeItems: "center", flexShrink: 0 }}>{mark?.node}</span>
      <div style={{ flex: 1, ...foldLineStyle, borderBottom: "1px solid var(--border)", paddingBottom: 6 }}>
        <FoldLine expanded={false}>{label}</FoldLine>
      </div>
    </div>
  );
}

function Bubble({ text }: { text: string }) {
  return (
    <div style={{ display: "flex", justifyContent: "flex-end", margin: "18px 0 10px" }}>
      <span style={{ background: "var(--accent-soft)", color: "var(--fg-strong)", borderRadius: 12, padding: "8px 14px", fontSize: 14 }}>{text}</span>
    </div>
  );
}

const Row = ({ children }: { children: React.ReactNode }) => <div style={{ paddingLeft: 32 }}>{children}</div>;

function App() {
  return (
    <div style={{ background: "var(--bg)", minHeight: "100vh", padding: "16px 40px", boxSizing: "border-box", display: "grid", placeItems: "center", fontFamily: "var(--font-ui)", color: "var(--fg)" }}>
      <div style={{ width: 760, maxWidth: "100%" }}>
        <Bubble text="yo" />
        <Row><HeadsUpRow runId="run_cc" text="also edited feedtest.md" /></Row>
        <WorkedFor label="Worked for 1.2s" />
        <Bubble text="keep going" />
        <Row><HeadsUpRow runId="run_codex" text="also edited src/session.rs (+1 more)" /></Row>
        <Row><HeadsUpRow runId="run_kit" text="also edited src/auth.rs" /></Row>
        <Row><HeadsUpRow runId={null} text="you saved src/auth.rs in the editor" /></Row>
        <WorkedFor label="Worked for 3.4s" />
      </div>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
