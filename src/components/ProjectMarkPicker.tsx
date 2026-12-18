// ProjectMarkPicker — choose the colour of a project's glass orb.
//
// Opened by right-clicking a project in the rail's Project view. The orb is
// shown large, the palette under it as small orbs — the same eight every mark
// is drawn from. "Automatic" gives the project back the colours its name
// hashes to.
//
// Every choice applies at once (the rail's own mark changes behind the
// sheet), so there is no Save; Escape or a click outside closes it.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Z } from "../zLayers";
import { clearProjectMarkChoice, setProjectMarkChoice, useProjectMarkChoice } from "../projectMarks";
import { GlassOrb, PROJECT_MARK_TINTS, useProjectMarkLook } from "./ProjectMark";

const MARGIN = 8;

export function ProjectMarkPicker({
  root,
  name,
  x,
  y,
  onClose,
}: {
  /** The project's folder — what the choice is saved under. */
  root: string;
  name: string;
  x: number;
  y: number;
  onClose: () => void;
}) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const [placed, setPlaced] = useState<{ left: number; top: number } | null>(null);
  const tint = useProjectMarkLook(name, root);
  const chosen = useProjectMarkChoice(root) !== undefined;

  useLayoutEffect(() => {
    const el = sheetRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setPlaced({
      left: Math.max(MARGIN, Math.min(x, window.innerWidth - rect.width - MARGIN)),
      top: Math.max(MARGIN, Math.min(y, window.innerHeight - rect.height - MARGIN)),
    });
  }, [x, y]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);


  // Portaled to <body>, like every menu: the rail's transforms would trap a
  // fixed sheet inside it.
  return createPortal(
    <div
      onMouseDown={onClose}
      onContextMenu={(e) => {
        e.preventDefault();
        onClose();
      }}
      style={{ position: "fixed", inset: 0, zIndex: Z.contextMenu }}
    >
      <div
        ref={sheetRef}
        role="dialog"
        aria-label={`Mark for ${name}`}
        className="popover-enter menu-glass klide-mark-picker"
        onMouseDown={(e) => e.stopPropagation()}
        style={{
          left: placed?.left ?? x,
          top: placed?.top ?? y,
          visibility: placed ? "visible" : "hidden",
        }}
      >
        <div className="klide-mark-picker-head">
          <span className="klide-mark-picker-title">{name}</span>
          <button
            type="button"
            className="klide-mark-picker-auto"
            data-on={!chosen || undefined}
            disabled={!chosen}
            title="Back to the mark the name gives it"
            onClick={() => clearProjectMarkChoice(root)}
          >
            Automatic
          </button>
        </div>

        <div className="klide-mark-picker-preview">
          <GlassOrb tint={tint} seed={name} size={72} />
        </div>

        <div className="klide-mark-picker-swatches" role="radiogroup" aria-label="Colour">
          {PROJECT_MARK_TINTS.map((t) => (
            <button
              key={t.name}
              type="button"
              role="radio"
              aria-checked={t.name === tint.name}
              aria-label={t.name}
              title={t.name[0].toUpperCase() + t.name.slice(1)}
              className="klide-mark-picker-swatch"
              data-on={t.name === tint.name || undefined}
              onClick={() => setProjectMarkChoice(root, { tint: t.name })}
            >
              <GlassOrb tint={t} seed={name} size={22} />
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}
