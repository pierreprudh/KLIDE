// InlineMenu — a flat text trigger that opens the picker surface (Focus's
// composer, Mission Control, the AI panel's machine row). Its own module so a
// surface can use the menu without loading all of Focus mode with it.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Z } from "../zLayers";
import { StackSideMenu, type Stack } from "./ai/StackSideMenu";
import { LetterMorph } from "./LetterMorph";
import { usePresence } from "../hooks/usePresence";

export type MenuOption = {
  label: string;
  value: string | number | undefined;
  /** Non-clickable section eyebrow inside the menu (provider groups). */
  heading?: boolean;
  /** Per-row mark, in the ModelPicker idiom (provider logo, effort bars). */
  icon?: ReactNode;
  /** Quiet second line under the label. */
  caption?: string;
  /** Quiet the row (or a whole stack's eyebrow): it exists but isn't usable
   *  yet — a provider with no API key resolved, for instance. */
  dimmed?: boolean;
  /** A flat row waiting for a check. Keep the menu open until it settles. */
  disabled?: boolean;
  /** The row's tooltip, when `resolve` has none to give. */
  title?: string;
  /** Turns the row into a way out instead of a choice: it grows a trailing ↗
   *  and clicking anywhere on it runs this rather than selecting the value.
   *  Focus uses it to send keyless providers to Settings → API keys. */
  resolve?: { title: string; run: () => void; showArrow?: boolean };
};

/** The "this leads out of here" mark — a small arrow to the top-right, the
 *  same stroke language as the rail glyphs. Sits at the end of a menu row that
 *  opens Settings instead of selecting a value. */
function ArrowUpRightIcon({ size = 12 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M7 17 17 7" />
      <path d="M8 7h9v9" />
    </svg>
  );
}

/** A flat text trigger opening the AI panel's picker surface — the same
 *  design as the ModelPicker dropdown: glass card, framed-icon header with a
 *  caption, hairline dividers, icon rows with the accent-tint active state.
 *  Portalled to <body> so no ancestor clip can swallow it. */
export function InlineMenu({
  label,
  display,
  options,
  selected,
  onSelect,
  onOpen,
  mono = false,
  leading,
  header,
  width = 236,
  variant = "text",
  ringRatio = 0,
  menuClassName,
  displayClassName,
  morphDisplay = false,
  title,
  align = "start",
  portalContainer,
}: {
  label: string;
  display: string;
  options: MenuOption[];
  selected: string | number | undefined;
  onSelect: (value: string | number | undefined) => void;
  onOpen?: () => void;
  mono?: boolean;
  /** Optional glyph before the value (the provider trigger's logo). */
  leading?: ReactNode;
  /** The picker header: framed icon + title + quiet caption. Omit it when the
   *  trigger already names what the menu is — the provider picker opens right
   *  under a logo and a provider name, so a "Provider / where this runs" block
   *  is a sentence you've already read. Skipping it also lets the glass show
   *  through the whole card instead of being capped by a tinted bar. */
  header?: { icon: ReactNode; title: string; caption: string };
  width?: number;
  /** "ring" renders the AI panel's context-meter circle as the trigger —
   *  28px round button, border track ring, accent arc — instead of text.
   *  `ringRatio` (0..1) drives the arc; the panel floors it at 2 so the glyph
   *  always reads as a meter.
   *
   *  **A ring means "this much of the window is used".** The context-window
   *  menu used to render one from `contextWindow / 131072` — the size the user
   *  had *chosen*, divided by the largest option. Picking 128K read as 100%
   *  full, 32K as 25%, and the default "Auto" sat on the 2% floor forever,
   *  while the visually identical ring in the AI panel showed real measured
   *  usage. There is no usage to show on the start stage — no conversation
   *  exists yet — so a setting gets a label, not a gauge. Only pass `ringRatio`
   *  a measured fraction. */
  variant?: "text" | "ring";
  ringRatio?: number;
  /** An extra class on the open menu, for a picker that shapes its own card. */
  menuClassName?: string;
  /** A class on the trigger's text, e.g. the working shimmer while it acts. */
  displayClassName?: string;
  /** The trigger's text changes letter by letter (LetterMorph): for a label
   *  that reports a state, not one that echoes a pick. */
  morphDisplay?: boolean;
  /** The trigger's tooltip, when it has more to say than `label`. */
  title?: string;
  /** Where the menu sits along its trigger: flush with its left edge, or
   *  centred under it (a trigger centred in a card). */
  align?: "start" | "center";
  /** Where the menu mounts: <body>, or the full-screen dialog it is opened
   *  from, so it paints above that dialog and stays in its focus trap. */
  portalContainer?: HTMLElement | null;
}) {
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  const [focusIdx, setFocusIdx] = useState(-1);
  // Headings make it the provider picker: each stack is one eyebrow and its
  // rows open in a card beside the menu (StackSideMenu, shared with the AI
  // panel's picker, so both open the same way).
  const presence = usePresence(open, 150);
  const stacked = options.some((o) => o.heading);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // Portalled to <body> (fixed, measured from the trigger) so it escapes the
  // composer card's `overflow: hidden` clip — the same reason the AI panel
  // portals its ModelPicker and mode menus.
  // Opens above its trigger (the composer sits at the bottom of the window);
  // a trigger too near the top for the menu to fit above opens it below.
  const [menuPos, setMenuPos] = useState<{ bottom?: number; top?: number; left: number } | null>(null);

  function toggleMenu() {
    if (open) {
      setOpen(false);
      return;
    }
    const r = rootRef.current?.getBoundingClientRect();
    if (!r) return;
    const anchor = align === "center" ? r.left + r.width / 2 - width / 2 : r.left;
    const left = Math.max(8, Math.min(Math.round(anchor), window.innerWidth - width - 8));
    const estimate = Math.min(340, options.reduce((h, o) => h + (o.caption ? 54 : 32), 12) + (header ? 46 : 0));
    setMenuPos(r.top - 8 < estimate + 8
      ? { top: Math.round(r.bottom + 8), left }
      : { bottom: Math.round(window.innerHeight - r.top + 8), left });
    setFocusIdx(-1);
    onOpen?.();
    setOpen(true);
  }

  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      const target = e.target as Node | null;
      if (rootRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      // Claimed here, on document, before any window listener: Escape closes
      // the menu first, and the dialog around it only on the next press.
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
    window.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const hasIcons = options.some((o) => !o.heading && o.icon);
  // The provider picker's stacks, as StackSideMenu reads them.
  const stacks: Stack[] = [];
  if (stacked) {
    for (const o of options) {
      if (o.heading) {
        stacks.push({ label: o.label, rows: [] });
        continue;
      }
      stacks[stacks.length - 1]?.rows.push({
        id: String(o.value),
        label: o.label,
        icon: o.icon,
        active: o.value === selected,
        dimmed: o.dimmed,
        disabled: o.disabled,
        leadout: !!o.resolve && o.resolve.showArrow !== false,
        title: o.resolve?.title ?? o.title,
        onPick: () => {
          setOpen(false);
          if (o.resolve) o.resolve.run();
          else onSelect(o.value);
        },
      });
    }
  }

  return (
    <div ref={rootRef} style={{ position: "relative", display: "flex", minWidth: 0 }}>
      {variant === "ring" ? (
        /* The AI panel's context-meter circle, verbatim: 28px round button,
           `--border` track ring, accent arc floored at 2% so the glyph
           always reads as a meter. */
        <button
          type="button"
          onClick={toggleMenu}
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
          aria-label={`${label} — ${display}`}
          aria-haspopup="listbox"
          aria-expanded={open}
          title={`${label} · ${display}`}
          style={{
            width: 28,
            height: 28,
            flexShrink: 0,
            display: "grid",
            placeItems: "center",
            border: "none",
            borderRadius: "50%",
            background: open || hover ? "var(--bg-hover)" : "transparent",
            color: "var(--accent-strong)",
            cursor: "default",
            transition:
              "background var(--motion-fast) var(--ease-out), color var(--motion-med) var(--ease-out)",
          }}
        >
          <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
            <circle cx="11" cy="11" r="7.5" fill="none" stroke="var(--border)" strokeWidth="1.6" />
            <circle
              cx="11"
              cy="11"
              r="7.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              pathLength="100"
              strokeDasharray={`${Math.max(2, Math.round(ringRatio * 100))} 100`}
              transform="rotate(-90 11 11)"
              style={{
                transition:
                  "stroke-dasharray var(--motion-med) var(--ease-out), stroke var(--motion-med) var(--ease-out)",
              }}
            />
          </svg>
        </button>
      ) : (
      <button
        type="button"
        onClick={toggleMenu}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={title ?? label}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          height: 26,
          border: "var(--line-w) solid transparent",
          background: open || hover ? "var(--bg-hover)" : "transparent",
          padding: "0 9px 0 8px",
          borderRadius: "var(--radius-lg)",
          fontSize: 11,
          fontWeight: 500,
          fontFamily: mono ? "var(--font-mono)" : "inherit",
          color: open || hover ? "var(--fg-strong)" : "var(--fg-subtle)",
          cursor: "default",
          minWidth: 0,
          transition:
            "color var(--motion-fast) var(--ease-out), background var(--motion-fast) var(--ease-out)",
        }}
      >
        {leading && <span style={{ display: "flex", flexShrink: 0 }}>{leading}</span>}
        <span
          className={morphDisplay ? undefined : displayClassName}
          style={{
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            maxWidth: 170,
          }}
        >
          {morphDisplay ? <LetterMorph text={display} className={displayClassName} /> : display}
        </span>
        <svg
          width="9"
          height="9"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
          style={{
            flexShrink: 0,
            color: "var(--fg-dim)",
            transform: open ? "rotate(180deg)" : "none",
            transition: "transform var(--motion-fast) var(--ease-out)",
          }}
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      )}
      {presence.mounted && menuPos && stacked && createPortal(
        <div ref={menuRef} style={{ position: "fixed", bottom: menuPos.bottom, top: menuPos.top, left: menuPos.left, zIndex: Z.popover }}>
          <StackSideMenu stacks={stacks} leaving={presence.leaving} origin={menuPos.top !== undefined ? "top left" : "bottom left"} />
        </div>,
        portalContainer ?? document.body
      )}
      {presence.mounted && menuPos && !stacked && createPortal(
        <div
          ref={menuRef}
          role="listbox"
          aria-label={label}
          className={menuClassName ? `picker-menu menu-glass ${menuClassName}` : "picker-menu menu-glass"}
          data-leaving={presence.leaving}
          style={{
            transformOrigin: `${menuPos.top !== undefined ? "top" : "bottom"} ${align === "center" ? "center" : "left"}`,
            position: "fixed",
            bottom: menuPos.bottom,
            top: menuPos.top,
            left: menuPos.left,
            width,
            maxHeight: 340,
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            zIndex: Z.popover,
          }}
        >
          {/* Header — same frame as the ModelPicker's: a bordered icon tile,
              the menu's name, and a quiet caption. Menus whose trigger already
              names them go without, and open straight onto their options. */}
          {header && (
          <div
            style={{
              flexShrink: 0,
              display: "flex",
              alignItems: "center",
              gap: 9,
              padding: "10px 12px 9px",
              borderBottom: "var(--hairline-panel)",
              background: "color-mix(in srgb, var(--panel-highlight) 30%, transparent)",
            }}
          >
            <span
              style={{
                display: "grid",
                placeItems: "center",
                width: 26,
                height: 26,
                borderRadius: 8,
                background: "var(--bg-elevated)",
                border: "var(--hairline)",
                color: "var(--fg-subtle)",
                flexShrink: 0,
              }}
            >
              {header.icon}
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: "var(--fg-strong)",
                  letterSpacing: "-0.005em",
                }}
              >
                {header.title}
              </div>
              <div style={{ fontSize: 11, color: "var(--fg-dim)", marginTop: 1 }}>
                {header.caption}
              </div>
            </div>
          </div>
          )}
          {/* Row geometry reads --inline-menu-* custom properties, so a picker
              that shapes its own card (`menuClassName`) restyles its rows in
              CSS, on the token scale, without overriding inline styles. */}
          <div className="menu-scroll" style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "var(--inline-menu-pad, 5px)" }}>
            {options.map((o, idx) => {
              const active = o.value === selected;
              const focused = idx === focusIdx;
              return (
                <button
                  key={String(o.value)}
                  type="button"
                  role="option"
                  aria-selected={active}
                  disabled={o.disabled}
                  aria-label={o.caption ? o.label : undefined}
                  aria-describedby={o.caption ? `${menuId}-${idx}` : undefined}
                  title={o.resolve?.title ?? o.title ?? o.caption}
                  onClick={() => {
                    setOpen(false);
                    if (o.resolve) {
                      o.resolve.run();
                      return;
                    }
                    onSelect(o.value);
                  }}
                  onMouseEnter={() => setFocusIdx(idx)}
                  onMouseLeave={() => setFocusIdx((i) => (i === idx ? -1 : i))}
                  style={{
                    display: "block",
                    width: "100%",
                    padding: "var(--inline-menu-row-pad, 7px 9px)",
                    border: "none",
                    borderRadius: "var(--inline-menu-row-radius, var(--radius-sm))",
                    background: active
                      ? "var(--inline-menu-active-bg, var(--menu-row-active))"
                      : focused
                        ? "var(--menu-row-hover)"
                        : "transparent",
                    color: "var(--fg-strong)",
                    textAlign: "left",
                    cursor: "default",
                    transition: "background var(--motion-fast) var(--ease-out)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "var(--inline-menu-gap, 6px)" }}>
                    {hasIcons && (
                      <span
                        style={{
                          width: 20,
                          height: 20,
                          flexShrink: 0,
                          display: "grid",
                          placeItems: "center",
                          color: "var(--fg-subtle)",
                          opacity: o.dimmed ? 0.4 : 1,
                          transition: "opacity var(--motion-fast) var(--ease-out)",
                        }}
                      >
                        {o.icon}
                      </span>
                    )}
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        fontSize: "var(--inline-menu-label-size, 12px)",
                        fontWeight: active ? "var(--inline-menu-active-weight, 550)" : 500,
                        fontFamily: mono ? "var(--font-mono)" : "inherit",
                        opacity: o.dimmed ? 0.45 : 1,
                        transition: "opacity var(--motion-fast) var(--ease-out)",
                      }}
                    >
                      {o.label}
                    </span>
                    {o.resolve && o.resolve.showArrow !== false && (
                      <span
                        className="menu-leadout"
                        style={{ flexShrink: 0, display: "grid", placeItems: "center" }}
                      >
                        <ArrowUpRightIcon />
                      </span>
                    )}
                  </div>
                  {o.caption && (
                    <div
                      id={`${menuId}-${idx}`}
                      style={{
                        marginTop: 2,
                        marginLeft: hasIcons ? 26 : 0,
                        fontSize: 11,
                        color: "var(--fg-dim)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {o.caption}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>,
        portalContainer ?? document.body
      )}
    </div>
  );
}
