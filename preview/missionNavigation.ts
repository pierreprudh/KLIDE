import type { MissionView } from "../src/components/missionControl/MissionViewTabs";

// Exercise the three real surfaces with their respective desktop fixtures.
export function openMissionPreview(view: MissionView) {
  const page = view === "runs" ? "mission-control" : view;
  const query = new URLSearchParams(location.search);
  query.set("mission", "1");
  if (view === "scheduled") query.set("overnight", "1");
  location.assign(`/preview/${page}.html?${query}`);
}
