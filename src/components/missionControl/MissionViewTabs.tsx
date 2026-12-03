// Mission Control's views — the runs that have started, the ones that are
// scheduled to, and what klide-bot's night shift left for the morning — as
// round tabs beside its title. Both views draw this same
// strip in their headers, so switching never moves it.

export type MissionView = "runs" | "scheduled" | "night-shift";

const VIEWS: { id: MissionView; label: string }[] = [
  { id: "runs", label: "Runs" },
  { id: "scheduled", label: "Scheduled" },
  { id: "night-shift", label: "Night shift" },
];

export function MissionViewTabs({ value, onChange, scheduledNote, nightShiftNote }: {
  value: MissionView;
  onChange: (view: MissionView) => void;
  /** Something wrong with a schedule, in words ("1 failed"). */
  scheduledNote?: string;
  /** What the newest night shift left to do, in words ("2 need fixes"). */
  nightShiftNote?: string;
}) {
  return (
    <div className="mission-view-tabs" role="tablist" aria-label="Mission Control views">
      {VIEWS.map(({ id, label }, index) => (
        <button
          key={id}
          id={`mission-view-${id}`}
          type="button"
          role="tab"
          aria-selected={value === id}
          tabIndex={value === id ? 0 : -1}
          onClick={() => { if (value !== id) onChange(id); }}
          onKeyDown={(event) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const next = event.key === "Home" ? 0
              : event.key === "End" ? VIEWS.length - 1
              : (index + (event.key === "ArrowRight" ? 1 : -1) + VIEWS.length) % VIEWS.length;
            onChange(VIEWS[next].id);
          }}
        >
          {label}
          {id === "scheduled" && scheduledNote ? <span className="mission-view-note">{scheduledNote}</span> : null}
          {id === "night-shift" && nightShiftNote ? <span className="mission-view-note">{nightShiftNote}</span> : null}
        </button>
      ))}
    </div>
  );
}
