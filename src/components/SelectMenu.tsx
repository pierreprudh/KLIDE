// SelectMenu — a form's choice field in Klide's own menu, where a native
// <select> would open macOS's. Focus stays on the trigger: the arrow keys,
// Home, End and typing move through the options, Enter picks, Escape closes.

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Z } from "../zLayers";
import { CheckIcon, ChevronIcon } from "../icons";
import { usePresence } from "../hooks/usePresence";
import "./selectMenu.css";

/** `hint` follows the label, quieter: spacing and opacity, never a dot. */
export type SelectOption = { value: string; label: string; hint?: string; caption?: string };
type Place = { left: number; width: number; maxHeight: number; top?: number; bottom?: number };

const MAX_HEIGHT = 300;

export function SelectMenu({ label, value, options, onChange, minWidth = 200 }: {
  label: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  minWidth?: number;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [place, setPlace] = useState<Place>();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: "", at: 0 });
  const presence = usePresence(open, 150);
  const current = options.findIndex(o => o.value === value);

  function show() {
    // A trigger inside a bordered field opens a menu as wide as the field.
    const box = (trigger.current!.closest(".field") ?? trigger.current!).getBoundingClientRect();
    const width = Math.min(Math.max(box.width, minWidth), innerWidth - 16);
    const wanted = Math.min(MAX_HEIGHT, options.length * 42 + 12);
    const below = innerHeight - box.bottom - 14;
    const up = below < wanted && box.top - 14 > below;
    setPlace({
      width,
      left: Math.max(8, Math.min(box.right - width, innerWidth - width - 8)),
      maxHeight: Math.min(MAX_HEIGHT, up ? box.top - 14 : below),
      ...(up ? { bottom: innerHeight - box.top + 6 } : { top: box.bottom + 6 }),
    });
    setActive(Math.max(0, current));
    setOpen(true);
    // WebKit does not focus a clicked button; without focus the menu never
    // hears its keys, and Escape reaches the window around it instead.
    trigger.current!.focus({ preventScroll: true });
  }

  function choose(index: number) {
    setOpen(false);
    const option = options[index];
    if (option && option.value !== value) onChange(option.value);
  }

  function onKeyDown(event: React.KeyboardEvent) {
    const last = options.length - 1;
    const letter = event.key.length === 1 && event.key !== " " && !event.metaKey && !event.ctrlKey && !event.altKey;
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) { event.preventDefault(); show(); }
      return;
    }
    if (event.key === "Tab") { setOpen(false); return; }
    const to = { ArrowDown: Math.min(last, active + 1), ArrowUp: Math.max(0, active - 1), Home: 0, End: last }[event.key];
    if (to !== undefined) setActive(to);
    else if (event.key === "Enter" || event.key === " ") choose(active);
    // Closes the menu only: what is around it answers the next Escape.
    else if (event.key === "Escape") { event.stopPropagation(); setOpen(false); }
    else if (letter) {
      const text = (event.timeStamp - typed.current.at < 700 ? typed.current.text : "") + event.key.toLowerCase();
      typed.current = { text, at: event.timeStamp };
      const found = options.findIndex(o => o.label.toLowerCase().startsWith(text));
      if (found >= 0) setActive(found);
    } else return;
    event.preventDefault();
  }

  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !menu.current?.contains(target)) setOpen(false);
    };
    const close = () => setOpen(false);
    window.addEventListener("mousedown", away);
    window.addEventListener("scroll", away, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("scroll", away, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (open) menu.current?.querySelector("[data-active=true]")?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  return <>
    <button ref={trigger} type="button" role="combobox" className="klide-select" aria-label={label} aria-haspopup="listbox"
      aria-expanded={open} aria-controls={open ? id : undefined} aria-activedescendant={open ? `${id}-${active}` : undefined}
      onClick={() => open ? setOpen(false) : show()} onKeyDown={onKeyDown}>
      <span>{options[current]?.label ?? value}{options[current]?.hint && <em>{options[current].hint}</em>}</span>
      <ChevronIcon open={open} size={13} />
    </button>
    {presence.mounted && place && createPortal(
      <div ref={menu} id={id} role="listbox" aria-label={label} className="picker-menu menu-glass menu-scroll klide-select-menu"
        data-leaving={presence.leaving} style={{ ...place, zIndex: Z.popover, transformOrigin: place.top === undefined ? "bottom right" : "top right" }}
        // Focus stays on the trigger.
        onMouseDown={event => event.preventDefault()}>
        {options.map((option, i) => <div key={option.value} id={`${id}-${i}`} role="option" aria-selected={i === current}
          aria-label={option.label} data-active={i === active} onMouseMove={() => setActive(i)}
          // React carries this click up to a <label> around the trigger.
          onClick={event => { event.stopPropagation(); choose(i); }}>
          <span>{option.label}{option.hint && <em>{option.hint}</em>}{option.caption && <small>{option.caption}</small>}</span>
          {i === current && <CheckIcon size={14} />}
        </div>)}
      </div>, document.body)}
  </>;
}
