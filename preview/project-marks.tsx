// Project marks — the glass orb per project, for a spread of names, at rail size
// and large. npx vite --port 1437 → /preview/project-marks.html?theme=dark
import ReactDOM from "react-dom/client";
import "../src/styles/tokens.css";
import { ProjectMark } from "../src/components/ProjectMark";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "klide-light";
const NAMES = ["KIDE", "Onetraak", "models", "website", "deck", "usage_tool", "Portfolio", "klide-acceptance", "dotfiles", "notes", "api", "mobile"];

ReactDOM.createRoot(document.getElementById("root")!).render(
  <div style={{ padding: 24, display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 20, color: "var(--fg)", fontFamily: "system-ui", fontSize: 13 }}>
    {NAMES.map((name) => (
      <div key={name} style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <ProjectMark name={name} size={72} />
        <ProjectMark name={name} size={32} />
        <ProjectMark name={name} size={14} />
        <span>{name}</span>
      </div>
    ))}
  </div>,
);
