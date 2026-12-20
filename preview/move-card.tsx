// The Move card in each state: ?state=review|moving|failed&theme=…
import { createRoot } from "react-dom/client";
import "../src/styles/tokens.css";
import { MoveCard, type MoveArt, type MoveCardState } from "../src/components/MoveCard";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "klide-light";
const states: Record<string, MoveCardState> = {
  review: { kind: "review" },
  moving: { kind: "moving", step: "history" },
  failed: { kind: "failed", error: "Can't reach klide-personal-vps. Check that it's on, then try again." },
};
const state = states[params.get("state") ?? "review"];
const arts: MoveArt[] = ["globe", "pair", "horizon"];
createRoot(document.getElementById("root")!).render(
  <div style={{ background: "var(--bg)", minHeight: "100vh", display: "flex", flexWrap: "wrap", gap: 32, padding: 40, alignItems: "flex-start", justifyContent: "center" }}>
    {arts.map((art, i) => (
      <div key={art} style={{ display: "grid", gap: 10 }}>
        <span style={{ color: "var(--fg-subtle)", fontSize: 12 }}>{"ABC"[i]} · {art}</span>
        <MoveCard inline art={art} provider="claude-code" title="Yo remember the word watermelon" project="/Users/pierre.prudhomme/Code/KIDE"
          machine="klide-vps" state={state} onMove={() => {}} onCancel={() => {}} />
      </div>
    ))}
  </div>,
);
