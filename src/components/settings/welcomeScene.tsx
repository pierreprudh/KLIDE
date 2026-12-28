// Settings → Appearance → Welcome: which picture sits beside your spaces.

import { useState } from "react";
import { useDarkTheme } from "../ScenePlayer";
import { BRAND_SCENES, dealScenes, sceneSrc, type BrandSceneId, type WelcomeScene } from "../brandScenes";

const fill = { display: "block", width: "100%", height: "100%", objectFit: "cover" } as const;

export function WelcomeSceneCards({ value, onChange }: { value: WelcomeScene; onChange: (v: WelcomeScene) => void }) {
  const dark = useDarkTheme();
  const [deal] = useState(() => dealScenes().slice(0, 4));
  const still = (id: BrandSceneId) => <img key={id} src={sceneSrc(id, dark, true)} alt="" draggable={false} style={fill} />;
  const cards: { value: WelcomeScene; label: string; preview: React.ReactNode }[] = [
    { value: "shuffle", label: "Shuffle", preview: <span style={{ display: "grid", gridTemplateColumns: `repeat(${deal.length}, 1fr)`, height: "100%" }}>{deal.map(still)}</span> },
    ...BRAND_SCENES.map((scene) => ({ value: scene.id, label: scene.label, preview: still(scene.id) })),
  ];

  return (
    <div style={{ padding: "14px 18px 16px" }}>
      <div className="klide-row-title">Picture</div>
      <div className="klide-row-description" style={{ marginBottom: 12 }}>
        The picture beside your spaces. Shuffle moves through all of them; pick one to keep it.
      </div>
      <div
        role="radiogroup"
        aria-label="Welcome picture"
        style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(112px, 1fr))", gap: 10 }}
      >
        {cards.map((card) => {
          const active = card.value === value;
          return (
            <button
              key={card.value}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => onChange(card.value)}
              style={{ padding: 0, border: "none", background: "none", cursor: "default", textAlign: "left", display: "grid", gap: 7 }}
            >
              <span
                style={{
                  display: "block",
                  aspectRatio: "3 / 2",
                  borderRadius: "var(--radius-sm)",
                  overflow: "hidden",
                  border: `1px solid ${active ? "var(--accent)" : "var(--border-strong)"}`,
                  boxShadow: active ? "0 0 0 1px var(--accent)" : "none",
                  transition: "border-color var(--motion-fast) var(--ease-out), box-shadow var(--motion-fast) var(--ease-out)",
                }}
              >
                {card.preview}
              </span>
              <span style={{ fontSize: 12.5, lineHeight: 1.2, color: active ? "var(--fg-strong)" : "var(--fg-subtle)", fontWeight: active ? 600 : 500 }}>
                {card.label}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
