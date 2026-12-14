// Source for the provider marks Kit's terminal picker draws: one tile per
// brand, in the dark theme. scripts/kit-logos.mjs screenshots each tile into
// src-tauri/src/agent/kit_tui/logos/.
import { createRoot } from "react-dom/client";
import "../src/styles/tokens.css";
import { ProviderLogo } from "../src/components/ai/icons";

export const BRANDS = new URLSearchParams(location.search).get("brands")?.split(",") ?? [];

createRoot(document.getElementById("root")!).render(
  <div style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: 8, background: "transparent" }}>
    {BRANDS.map(b => (
      <div key={b} data-brand={b} style={{ width: 32, height: 32, display: "grid", placeItems: "center" }}>
        <ProviderLogo id={b as never} size={28} />
      </div>
    ))}
  </div>,
);
