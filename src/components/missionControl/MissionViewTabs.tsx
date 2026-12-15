import { Tooltip } from "../Tooltip";

// Keep the view switcher in the same position throughout Mission Control.
const VIEWS = [
  { id: "runs", label: "Runs", hint: "Follow active work and reopen past runs" },
  { id: "scheduled", label: "Scheduled", hint: "Choose what runs automatically and when" },
  { id: "night-shift", label: "Night shift", hint: "Schedule codebase scans and review reports or pull requests" },
] as const;

export type MissionView = typeof VIEWS[number]["id"];
export type MissionNavigation = {
  onChange: (view: MissionView) => void;
  scheduledNote?: string;
  nightShiftNote?: string;
};

export function MissionViewTabs({ value, onChange, scheduledNote, nightShiftNote }: MissionNavigation & { value: MissionView }) {
  return (
    <div className="mission-view-tabs" role="tablist" aria-label="Mission Control views">
      {VIEWS.map(({ id, label, hint }, index) => (
        <Tooltip key={id} label={hint} placement="bottom" delay={400}>
          <button
            aria-description={hint}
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
        </Tooltip>
      ))}
    </div>
  );
}
