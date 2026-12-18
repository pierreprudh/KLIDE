// ProjectMarkPicker — choose the colour of a project's glass orb.
//
// Opened by right-clicking a project in the rail's Project view. The orb is
// shown large, the palette under it as small orbs — the same eight every mark
// is drawn from. Each swatch is its own design — its colour and its own
// pixel layout — and picking one takes both. Shuffle deals new layouts to the
// other swatches (the one the project wears keeps its own); reset gives the
// project back the mark its name gives it.
//
// Every choice applies at once (the rail's own mark changes behind the
// sheet), so there is no Save; Escape or a click outside closes it.
//
// From the keyboard it behaves like a native colour well: it opens with focus
// on the current colour, the arrows walk the palette (and choose, the way a
// radio group does), Tab moves between the icons and the palette without
// leaving the sheet, and closing hands focus back to where it was.

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Z } from "../zLayers";
import { clearProjectMarkChoice, setProjectMarkChoice, useProjectMarkChoice } from "../projectMarks";
import { GlassOrb, PROJECT_MARK_TINTS, projectMarkTint, useProjectMarkLook } from "./ProjectMark";
import { ResetIcon, ShuffleIcon } from "../icons";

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
  const { tint, seed } = useProjectMarkLook(name, root);
  const shuffleRef = useRef<HTMLButtonElement>(null);
  const chosen = useProjectMarkChoice(root) !== undefined;
  const resetRef = useRef<HTMLButtonElement>(null);
  const swatchRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const current = Math.max(0, PROJECT_MARK_TINTS.findIndex((t) => t.name === tint.name));

  // One layout per swatch. The worn one keeps the project's seed; the rest
  // start from the name and each colour, so every swatch differs.
  const dealFrom = (worn: number, wornSeed: string) =>
    PROJECT_MARK_TINTS.map((t, i) => (i === worn ? wornSeed : `${name}·${t.name}`));
  const [deal, setDeal] = useState<string[]>(() => dealFrom(current, seed));
  const random = () => Math.random().toString(36).slice(2, 10);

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
    setProjectMarkChoice(root, { tint: PROJECT_MARK_TINTS[i].name, seed: deal[i] });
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

  // Tab and Shift-Tab stay inside the sheet: shuffle, reset (when it can
  // act) and the palette's one tab stop, round and round.
  function onSheetKey(e: ReactKeyboardEvent) {
    if (e.key !== "Tab") return;
    const stops = [shuffleRef.current, chosen ? resetRef.current : null, swatchRefs.current[current]].filter(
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
            ref={shuffleRef}
            type="button"
            className="klide-mark-picker-icon"
            title="New designs"
            aria-label="New designs"
            onClick={() => setDeal((d) => d.map((s, i) => (i === current ? s : random())))}
          >
            <ShuffleIcon size={14} />
          </button>
          <button
            ref={resetRef}
            type="button"
            className="klide-mark-picker-icon"
            disabled={!chosen}
            title="Reset to the default mark"
            aria-label="Reset to the default mark"
            onClick={() => {
              clearProjectMarkChoice(root);
              const back = PROJECT_MARK_TINTS.findIndex((t) => t.name === projectMarkTint(name).name);
              setDeal(dealFrom(Math.max(0, back), name));
              // The button goes quiet once used; focus moves to the palette.
              requestAnimationFrame(() => {
                const back = PROJECT_MARK_TINTS.findIndex((t) => t.name === projectMarkTint(name).name);
                swatchRefs.current[Math.max(0, back)]?.focus({ preventScroll: true });
              });
            }}
          >
            <ResetIcon size={14} />
          </button>
        </div>

        <div className="klide-mark-picker-preview">
          <GlassOrb tint={tint} seed={seed} size={72} />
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
              <GlassOrb tint={t} seed={deal[i]} size={22} />
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}
