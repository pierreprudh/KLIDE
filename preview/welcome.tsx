// Throwaway page for the Welcome screen, without launching Tauri.
//
// It renders the real WelcomeScreen inside the same full-height wrapper
// App.tsx gives it, with stub handlers — what this page proves is the visual
// half: the pixel film filling its card, the narrow-window stack, and the
// reduced-motion still.
//
//   npx vite --port 1421   →  http://localhost:1421/preview/welcome.html
//   ?theme=dark | klide-light | sage-garden | …
import ReactDOM from "react-dom/client";
import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/700.css";
import "@fontsource/monaspace-neon/400.css";
import "../src/styles/tokens.css";
import { WelcomeScreen } from "../src/components/WelcomeScreen";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "klide-light";

// ?spaces=2 seeds that many spaces; ?sweep=90deg freezes the selection ring mid-draw.
const seed = Number(params.get("spaces") ?? 0);
if (seed) localStorage.setItem("klide.spaces", JSON.stringify(
  ["Work", "Personal", "Client", "Lab"].slice(0, seed).map((name, i) => ({ id: String(i), name, github: i === 1 ? "octocat" : "", email: "", folders: [] })),
));
const sweep = params.get("sweep");
if (sweep) document.head.insertAdjacentHTML("beforeend",
  `<style>.ks-person[data-on] .ks-face::after { --ks-sweep: ${sweep} !important; transition: none !important; }</style>`);

const noop = () => {};

ReactDOM.createRoot(document.getElementById("root")!).render(
  <div style={{ height: "100vh", display: "flex", flexDirection: "column", background: "var(--bg-elevated)" }}>
    <WelcomeScreen
      recentFolders={params.has("first") ? [] : ["/Users/you/Documents/klide", "/Users/you/code/notes", "/Users/you/code/site"]}
      onOpenFolder={noop}
      onOpenRecent={(path) => { if (params.has("first")) document.title = "Opened " + path; }}
      onOpenSettings={noop}
    />
  </div>,
);
