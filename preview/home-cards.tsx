// The starter prompts of a project's first task, against the real tokens.
//
//   npx vite --port 1421      →  http://localhost:1421/preview/home-cards.html
//   ?theme=cerulean | cerulean-dark | …
import ReactDOM from "react-dom/client";
import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/700.css";
import "../src/styles/tokens.css";
import { StarterCard, STARTERS } from "../src/components/FocusMode";

const THEME = new URLSearchParams(location.search).get("theme") ?? "cerulean";
document.documentElement.dataset.theme = THEME;

function Page() {
  return (
    <div style={{ padding: "48px 40px", background: "var(--bg)", minHeight: "100vh", color: "var(--fg)" }}>
      <section className="klide-focus-hero" style={{ margin: 0, maxWidth: 1600 }}>
        <div className="klide-focus-card-area klide-focus-starters">
          <div>
            <div className="klide-focus-card-label">Choose a prompt to edit or write your own.</div>
            <div className="klide-focus-card-grid">
              {STARTERS.map((s, i) => (
                <StarterCard key={s.title} title={s.title} sub={s.sub} icon={s.icon} index={i} onClick={() => {}} />
              ))}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(<Page />);
