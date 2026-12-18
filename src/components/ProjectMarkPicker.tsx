// ProjectMarkPicker — choose a project's mark: which pebble, which colour.
//
// Opened by right-clicking a project in the rail's Project view. The mark is
// shown large, and its pebbles are the control: click one to move the colour
// there. Under it, the palette — the same eight tints every mark is drawn
// from, so a chosen mark can never leave the logo's register. "Automatic"
// gives the project back the mark its name hashes to.
//
// Every choice applies at once (the rail's own mark changes behind the
// sheet), so there is no Save; Escape or a click outside closes it.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Z } from "../zLayers";
import { clearProjectMarkChoice, setProjectMarkChoice, useProjectMarkChoice } from "../projectMarks";
import { PEBBLES, PROJECT_MARK_TINTS, tintStyle, useProjectMarkLook } from "./ProjectMark";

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
  const { tint, pebble } = useProjectMarkLook(name, root);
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

  const choose = (next: { tint?: string; pebble?: number }) =>
    setProjectMarkChoice(root, { tint: next.tint ?? tint.name, pebble: next.pebble ?? pebble });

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

        {/* The pebbles are the control: click one to move the colour there. */}
        <svg
          className="klide-project-mark klide-mark-picker-preview"
          viewBox="-17 0 773 773"
          role="radiogroup"
          aria-label="Tinted pebble"
          style={tintStyle(tint)}
        >
          {PEBBLES.map((d, i) => (
            <path
              key={i}
              d={d}
              role="radio"
              aria-checked={i === pebble}
              aria-label={`Pebble ${i + 1}`}
              tabIndex={0}
              className={i === pebble ? "klide-project-mark-accent" : "klide-mark-picker-pebble"}
              onClick={() => choose({ pebble: i })}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  choose({ pebble: i });
                }
              }}
            />
          ))}
        </svg>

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
              style={tintStyle(t)}
              onClick={() => choose({ tint: t.name })}
            />
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}
