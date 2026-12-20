// The Move card in each state: ?state=review|moving|failed&theme=…
import { createRoot } from "react-dom/client";
import "../src/styles/tokens.css";
import { MoveCard, type MoveCardState } from "../src/components/MoveCard";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "klide-light";
const states: Record<string, MoveCardState> = {
  review: { kind: "review" },
  moving: { kind: "moving", step: "history" },
  failed: { kind: "failed", error: "Can't reach klide-personal-vps. Check that it's on, then try again." },
};
const state = states[params.get("state") ?? "review"];
createRoot(document.getElementById("root")!).render(
  <div style={{ background: "var(--bg)", minHeight: "100vh", display: "grid", placeItems: "center" }}>
    <MoveCard inline provider="claude-code" title="Yo remember the word watermelon" project="/Users/pierre.prudhomme/Code/KIDE"
      machine="klide-vps" state={state} onMove={() => {}} onCancel={() => {}} />
  </div>,
);
