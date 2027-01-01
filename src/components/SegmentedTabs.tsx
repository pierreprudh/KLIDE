import type { CSSProperties, ReactNode } from "react";

/** The one segmented switch, in the macOS shape: a soft track holding equal
 *  segments and a single raised thumb that glides to whichever is chosen
 *  (transform only, see .klide-segmented). The segments themselves never
 *  fill — only their colour answers the thumb — so a change reads as one
 *  thing moving, not two boxes swapping. */
export function SegmentedTabs<T extends string>({
  value,
  options,
  onChange,
  margin = "0 12px 10px",
}: {
  value: T;
  options: { id: T; label: ReactNode; count?: number }[];
  onChange: (value: T) => void;
  margin?: string;
}) {
  const index = Math.max(0, options.findIndex((o) => o.id === value));
  return (
    <div
      role="tablist"
      className="klide-segmented"
      style={{ margin, "--seg-count": options.length, "--seg-index": index } as CSSProperties}
    >
      <span aria-hidden className="klide-segmented-thumb" />
      {options.map((option) => {
        const active = value === option.id;
        return (
          <button
            key={option.id}
            type="button"
            role="tab"
            aria-selected={active}
            data-active={active}
            className="klide-segmented-seg"
            onClick={() => onChange(option.id)}
          >
            {option.label}
            {/* Only the chosen segment says how many; the others are just
                names until the thumb reaches them, and the count fades in
                behind it. */}
            {active && option.count !== undefined && option.count > 0 && (
              <span className="klide-segmented-count">{option.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
