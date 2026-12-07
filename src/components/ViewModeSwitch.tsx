import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Z } from "../zLayers";
import { CheckIcon } from "../icons";

/**
 * One button for the app's views — Focus, Workspace, Free — instead of one
 * button per view. It behaves like a macOS pop-up button:
 *
 * - **Click** switches straight to the next view.
 * - **Press and hold** opens the menu; slide onto a view and release to pick
 *   it in one gesture. Releasing anywhere else closes it without a change.
 *
 * The button wears the current view's mark, so the foot never shows three
 * icons for one choice. The host performs the switch (it owns the morph).
 */
export type ViewMode = "classic" | "workspace" | "free";

export type ViewModeOption = { id: ViewMode; label: string; icon: ReactNode };

type Props = {
  value: ViewMode;
  options: readonly ViewModeOption[];
  onChange: (mode: ViewMode) => void;
};

/** Below this, a press is a click (next view); held longer, the menu opens. */
const HOLD_MS = 260;

export function ViewModeSwitch({ value, options, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const [hot, setHot] = useState<ViewMode | null>(null);
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  /** When the current press began; null once it has been released. */
  const pressAt = useRef<number | null>(null);
  const holdTimer = useRef<number | null>(null);
  const current = options.find((o) => o.id === value) ?? options[0];
  const uid = useId();
  const hintId = `${uid}-hint`;
  /** What the live region last said — a view change is announced, since the
   *  button keeps focus and only its label changes. Empty on mount. */
  const [announcement, setAnnouncement] = useState("");
  const lastValue = useRef(value);
  useEffect(() => {
    if (lastValue.current === value) return;
    lastValue.current = value;
    setAnnouncement(`${current.label} view`);
  }, [value, current.label]);
  useEffect(() => () => {
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
  }, []);
  // Focus follows the highlighted item, so a screen reader reads it and
  // arrow keys act on what is announced.
  useEffect(() => {
    if (!open || !hot) return;
    menuRef.current?.querySelector<HTMLElement>(`[data-view-mode="${hot}"]`)?.focus({ preventScroll: true });
  }, [open, hot]);

  function show() {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setPos({ left: rect.left, bottom: window.innerHeight - rect.top + 6 });
    setHot(value);
    setOpen(true);
  }

  function close() {
    // Focus was in the menu: hand it back to the button, never to <body>.
    if (menuRef.current?.contains(document.activeElement)) buttonRef.current?.focus({ preventScroll: true });
    setOpen(false);
    setHot(null);
    pressAt.current = null;
  }

  function next() {
    const i = options.findIndex((o) => o.id === value);
    onChange(options[(i + 1) % options.length].id);
  }

  function pick(mode: ViewMode) {
    close();
    if (mode !== value) onChange(mode);
  }

  /** Which option sits under the pointer, if any. */
  function optionAt(x: number, y: number): ViewMode | null {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-view-mode]");
    return (el?.dataset.viewMode as ViewMode | undefined) ?? null;
  }

  // While a press is held the pointer is captured by the button, so the menu
  // never sees it — track it at the document and resolve the release there.
  useEffect(() => {
    if (!open) return;
    const move = (e: PointerEvent) => {
      if (pressAt.current === null) return;
      const at = optionAt(e.clientX, e.clientY);
      if (at) setHot(at);
    };
    const up = (e: PointerEvent) => {
      if (pressAt.current === null) return;
      pressAt.current = null;
      const at = optionAt(e.clientX, e.clientY);
      if (at) return pick(at);
      close();
    };
    const outside = (e: PointerEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || buttonRef.current?.contains(t)) return;
      close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        buttonRef.current?.focus();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const i = options.findIndex((o) => o.id === hot);
        const step = e.key === "ArrowDown" ? 1 : -1;
        setHot(options[(i + step + options.length) % options.length].id);
      } else if (e.key === "Home" || e.key === "End") {
        e.preventDefault();
        setHot(options[e.key === "Home" ? 0 : options.length - 1].id);
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (hot) pick(hot);
      } else if (e.key === "Tab") {
        // A menu is not a place in the tab order: Tab leaves it closed.
        close();
      }
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", close);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, hot, value]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="klide-rail-view-switch"
        data-sound="tap"
        data-active={open || undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`View: ${current.label}`}
        aria-describedby={hintId}
        title={open ? undefined : `${current.label} — click for the next view, hold to choose`}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.releasePointerCapture?.(e.pointerId);
          if (open) return close();
          pressAt.current = performance.now();
          holdTimer.current = window.setTimeout(() => {
            holdTimer.current = null;
            if (pressAt.current !== null) show();
          }, HOLD_MS);
          // A release before the hold timer fires is a click: next view.
          const release = () => {
            document.removeEventListener("pointerup", release);
            if (holdTimer.current === null) return;
            window.clearTimeout(holdTimer.current);
            holdTimer.current = null;
            pressAt.current = null;
            next();
          };
          document.addEventListener("pointerup", release);
        }}
        onKeyDown={(e) => {
          if (open) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            next();
          } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            // The menu's own document listener mounts during this event; keep
            // the same keypress from reaching it and moving past the current view.
            e.stopPropagation();
            show();
          }
        }}
      >
        {current.icon}
      </button>
      <span id={hintId} className="visual-sr-only">
        Press Enter for the next view, or Down Arrow to choose one.
      </span>
      <span className="visual-sr-only" role="status" aria-live="polite">
        {announcement}
      </span>
      {open && pos &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="View"
            className="klide-view-menu"
            style={{ left: pos.left, bottom: pos.bottom, zIndex: Z.popover }}
          >
            {options.map((o) => (
              <div
                key={o.id}
                role="menuitemradio"
                tabIndex={-1}
                aria-checked={o.id === value}
                data-view-mode={o.id}
                data-hot={o.id === hot || undefined}
                className="klide-view-menu-item"
                onPointerEnter={() => setHot(o.id)}
                onClick={() => pick(o.id)}
              >
                <span className="klide-view-menu-icon">{o.icon}</span>
                <span className="klide-view-menu-label">{o.label}</span>
                <span className="klide-view-menu-check" aria-hidden>{o.id === value && <CheckIcon size={13} />}</span>
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
