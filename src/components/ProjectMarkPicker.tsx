// ProjectMarkPicker — choose the colour of a project's glass orb.
//
// Opened by right-clicking a project in the rail's Project view. The orb is
// shown large, the palette under it as small orbs — the same eight every mark
// is drawn from. "Automatic" gives the project back the colours its name
// hashes to.
//
// Every choice applies at once (the rail's own mark changes behind the
// sheet), so there is no Save; Escape or a click outside closes it.
//
// From the keyboard it behaves like a native colour well: it opens with focus
// on the current colour, the arrows walk the palette (and choose, the way a
// radio group does), Tab moves between Automatic and the palette without
// leaving the sheet, and closing hands focus back to where it was.

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Z } from "../zLayers";
import { clearProjectMarkChoice, setProjectMarkChoice, useProjectMarkChoice } from "../projectMarks";
import { GlassOrb, PROJECT_MARK_TINTS, projectMarkTint, useProjectMarkLook } from "./ProjectMark";

const MARGIN = 8;
/** Swatches per row — the arrows move by this much up and down. */
const COLUMNS = 4;

export function ProjectMarkPicker({
  root,
  name,
  x,
  y,
  returnFocusTo,
  onClose,
}: {
  /** The project's folder — what the choice is saved under. */
  root: string;
  name: string;
  x: number;
  y: number;
  /** Where focus goes on close — the project's line. A right-click does not
   *  focus the line it lands on, so the picker cannot just restore what had
   *  focus before. */
  returnFocusTo?: HTMLElement | null;
  onClose: () => void;
}) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const [placed, setPlaced] = useState<{ left: number; top: number } | null>(null);
  const tint = useProjectMarkLook(name, root);
  const chosen = useProjectMarkChoice(root) !== undefined;
  const autoRef = useRef<HTMLButtonElement>(null);
  const swatchRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const current = Math.max(0, PROJECT_MARK_TINTS.findIndex((t) => t.name === tint.name));

  // Focus goes back to the project's line on close (or whatever had it).
  useEffect(() => {
    const back = returnFocusTo ?? (document.activeElement as HTMLElement | null);
    return () => {
      if (back?.isConnected) back.focus({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Once placed (a hidden sheet cannot take focus), start on the current colour.
  useEffect(() => {
    if (placed) swatchRefs.current[current]?.focus({ preventScroll: true });
    // Only on arrival: later choices move focus themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placed]);

  function choose(index: number) {
    const n = PROJECT_MARK_TINTS.length;
    const i = ((index % n) + n) % n;
    setProjectMarkChoice(root, { tint: PROJECT_MARK_TINTS[i].name });
    swatchRefs.current[i]?.focus({ preventScroll: true });
  }

  function onPaletteKey(e: ReactKeyboardEvent) {
    const step: Record<string, number> = {
      ArrowRight: 1,
      ArrowLeft: -1,
      ArrowDown: COLUMNS,
      ArrowUp: -COLUMNS,
    };
    if (e.key in step) {
      e.preventDefault();
      choose(current + step[e.key]);
    } else if (e.key === "Home") {
      e.preventDefault();
      choose(0);
    } else if (e.key === "End") {
      e.preventDefault();
      choose(PROJECT_MARK_TINTS.length - 1);
    }
  }

  // Tab and Shift-Tab stay inside the sheet: Automatic (when it can act) and
  // the palette's one tab stop, round and round.
  function onSheetKey(e: ReactKeyboardEvent) {
    if (e.key !== "Tab") return;
    const stops = [chosen ? autoRef.current : null, swatchRefs.current[current]].filter(
      (el): el is HTMLButtonElement => !!el,
    );
    if (stops.length === 0) return;
    e.preventDefault();
    const at = stops.indexOf(document.activeElement as HTMLButtonElement);
    const next = (at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length;
    stops[next].focus({ preventScroll: true });
  }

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
        aria-modal="true"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onSheetKey}
        style={{
          left: placed?.left ?? x,
          top: placed?.top ?? y,
          visibility: placed ? "visible" : "hidden",
        }}
      >
        <div className="klide-mark-picker-head">
          <span className="klide-mark-picker-title">{name}</span>
          <button
            ref={autoRef}
            type="button"
            className="klide-mark-picker-auto"
            data-on={!chosen || undefined}
            disabled={!chosen}
            title="Back to the mark the name gives it"
            onClick={() => {
              clearProjectMarkChoice(root);
              // The button goes quiet once used; focus moves to the palette.
              requestAnimationFrame(() => {
                const back = PROJECT_MARK_TINTS.findIndex((t) => t.name === projectMarkTint(name).name);
                swatchRefs.current[Math.max(0, back)]?.focus({ preventScroll: true });
              });
            }}
          >
            Automatic
          </button>
        </div>

        <div className="klide-mark-picker-preview">
          <GlassOrb tint={tint} seed={name} size={72} />
        </div>

        <div className="klide-mark-picker-swatches" role="radiogroup" aria-label="Colour" onKeyDown={onPaletteKey}>
          {PROJECT_MARK_TINTS.map((t, i) => (
            <button
              key={t.name}
              ref={(el) => { swatchRefs.current[i] = el; }}
              type="button"
              role="radio"
              tabIndex={i === current ? 0 : -1}
              aria-checked={t.name === tint.name}
              aria-label={t.name}
              title={t.name[0].toUpperCase() + t.name.slice(1)}
              className="klide-mark-picker-swatch"
              data-on={t.name === tint.name || undefined}
              onClick={() => choose(i)}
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
