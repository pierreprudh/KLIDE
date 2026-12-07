// Browser-only fixture for the anchored workbench's Workspace-style tab strip
// at three widths: few tabs, crowded, and past the floor (scrolls).
import { createRoot } from "react-dom/client";
import { useState } from "react";
import "../src/styles/tokens.css";
import { TabBar } from "../src/components/TabBar";

const names = ["Design.md", "CONTEXT.md", "CLAUDE.md", "src/App.tsx", "src/components/TabBar.tsx", "src-tauri/src/lib.rs", "README.md", "src/styles/tokens.css", "package.json", "src/theme.ts", "TODO.md", "CHANGELOG.md"];
function Row({ n, width }: { n: number; width: number }) {
  const [active, setActive] = useState(Math.min(2, n - 1));
  const tabs = names.slice(0, n).map((p) => ({ path: `/r/${p}`, dirty: p === "README.md" }));
  return (
    <div style={{ width, marginBottom: 24, display: "flex", flexDirection: "column" }}>
      <TabBar tabs={tabs} activeIdx={active} onSelect={setActive} onClose={() => {}} workspaceRoot="/r" variant="workspace" />
      <div className="klide-workbench-pane" style={{ height: 60 }} />
    </div>
  );
}
document.documentElement.dataset.theme = new URLSearchParams(location.search).get("theme") ?? "light";
createRoot(document.getElementById("root")!).render(
  <div style={{ padding: 16 }}>
    <Row n={3} width={900} />
    <Row n={7} width={900} />
    <Row n={12} width={900} />
  </div>,
);
