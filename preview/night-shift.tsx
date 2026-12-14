// Throwaway page for Mission Control › Night shift (klide-bot's recaps).
//   http://localhost:1420/preview/night-shift.html   ?theme=dark   ?state=empty
//   ?toast=1 also fires the morning toast through the real hook.
import { useState } from "react";
import type { RecapTarget } from "../src/ipc/deepLink";
import ReactDOM from "react-dom/client";
import { openMissionPreview } from "./missionNavigation";
import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/700.css";
import "../src/styles/tokens.css";
import { NightShift } from "../src/components/NightShift";
import { notify } from "../src/toast";
import ToastHost from "../src/components/ToastHost";
import { useNightShiftNotice } from "../src/hooks/useNightShiftNotice";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "klide-light";
const now = Date.now();
const live = (state: string, review: string) => ({ state, review, mergeHead: state === "open" && review === "pass" ? "18c792d" : null });
const pr = (number: number, title: string, verdict: string, fix: string, l: ReturnType<typeof live> | null) => ({
  number, title, url: `https://github.com/pierreprudh/KLIDE/pull/${number}`, verdict, fix, state: "open", live: l,
});
const list = {
  repo: "pierreprudh/KLIDE",
  liveError: null,
  recaps: params.get("state") === "empty" ? [] : [
    { number: 720, title: "Night shift — Dec 3", url: "https://github.com/pierreprudh/KLIDE/issues/720", issueState: "open", createdAtMs: now - 3 * 3600e3, updatedAtMs: now - 3600e3, job: "Nightly audit", error: null, prs: [
      pr(711, "Release terminal resources when a session ends", "pass", "", live("open", "pass")),
      pr(712, "Stop background tasks when a terminal closes", "fail", "A task can still wait forever after the terminal closes. Cancel the wait on exit.", live("open", "fail")),
      pr(713, "Drop the stale Ollama model cache on server restart", "pass", "", live("merged", "pass")),
      pr(714, "Refuse a symlinked .klide/hooks.json", "pending", "", live("open", params.has("batch") ? "pass" : "pending")),
      pr(715, "Keep special characters in recap titles", "fail", "A vertical bar still splits the title into two columns. Add a test with multiple rows.", live("open", "fail")),
    ] },
    { number: 706, title: "Night shift — Dec 2", url: "https://github.com/pierreprudh/KLIDE/issues/706", issueState: "closed", createdAtMs: now - 27 * 3600e3, updatedAtMs: now - 20 * 3600e3, job: "Workspace cleanup", error: null, prs: [
      pr(700, "Tidy the toast stack", "pass", "", live("merged", "pass")),
      pr(701, "Fix rail flicker", "pass", "", live("merged", "pass")),
    ] },
    { number: 690, title: "Night shift — Nov 30", url: "https://github.com/pierreprudh/KLIDE/issues/690", issueState: "closed", createdAtMs: now - 75 * 3600e3, updatedAtMs: 0, job: "", error: "This recap uses format version 2; this Klide reads version 1.", prs: [] },
  ],
};
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  transformCallback: (cb: unknown) => cb,
  invoke: async (cmd: string, args: { number: number }) => {
    if (cmd === "plugin:opener|open_url") {
      notify("This demo uses sample changes. In Klide, the link opens GitHub.", { tone: "info" });
      return;
    }
    if (cmd === "agent_worker_statuses" || cmd === "agent_schedule_list") return [];
    if (cmd === "github_recaps") return structuredClone(list);
    if (cmd === "github_recap_merge") {
      await new Promise(r => setTimeout(r, 400));
      // In the batch example GitHub queues #714 and immediately merges #711.
      if (args.number === 711) list.recaps[0].prs[0].live = live("merged", "pass");
      return;
    }
    if (cmd === "github_recap_request_fix") { await new Promise(r => setTimeout(r, 400)); return "https://github.com/x"; }
    return null;
  },
};

function Preview() {
  const root = params.has("no-workspace") ? null : "/Users/pierre/KLIDE";
  const [request, setRequest] = useState<RecapTarget | null>(
    root ? null : { repo: "studio/atlas", recap: 733 },
  );
  const note = useNightShiftNotice(params.has("toast") ? root : null, setRequest);
  return <>
    <NightShift workspaceRoot={root} navigation={{ onChange: openMissionPreview, nightShiftNote: list.recaps.length ? note ?? "2 need fixes" : undefined }} request={request} />
    <ToastHost />
  </>;
}

ReactDOM.createRoot(document.getElementById("root")!).render(<Preview />);
