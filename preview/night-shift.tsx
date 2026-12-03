// Throwaway page for Mission Control › Night shift (klide-bot's recaps).
//   http://localhost:1420/preview/night-shift.html   ?theme=dark   ?state=empty
//   ?toast=1 also fires the morning toast through the real hook.
import ReactDOM from "react-dom/client";
import "../src/styles/tokens.css";
import { NightShift } from "../src/components/NightShift";
import ToastHost from "../src/components/ToastHost";
import { useNightShiftNotice } from "../src/hooks/useNightShiftNotice";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "klide-light";
const now = Date.now();
const live = (state: string, review: string, description = "") => ({ state, review, reviewDescription: description, headOid: "abc", isDraft: false, author: "klide-bot" });
const pr = (number: number, title: string, verdict: string, fix: string, l: ReturnType<typeof live> | null) => ({
  number, title, url: `https://github.com/pierreprudh/KLIDE/pull/${number}`, verdict, fix, state: "open", live: l,
});
const list = {
  repo: "pierreprudh/KLIDE",
  liveError: null,
  recaps: params.get("state") === "empty" ? [] : [
    { number: 720, title: "Night shift — Dec 3", url: "https://github.com/pierreprudh/KLIDE/issues/720", issueState: "open", createdAtMs: now - 3 * 3600e3, updatedAtMs: now - 3600e3, job: "nightly-audit", error: null, prs: [
      pr(711, "Close the PTY reader when a session exits mid-frame", "pass", "", live("open", "pass", "Passed (deepseek-v4.1-flash)")),
      pr(712, "Bound the coordination wait to the session's lifetime", "fail", "agent_wait can outlive its session — cancel the wait when the PTY exits.", live("open", "fail", "Blocking findings")),
      pr(713, "Drop the stale Ollama model cache on server restart", "pass", "", live("merged", "pass")),
      pr(714, "Refuse a symlinked .klide/hooks.json", "pending", "", live("open", "pending")),
      pr(715, "Escape backticks in the recap table", "fail", "Two findings: the title escape misses `|`, and the test only covers one row.", live("open", "fail")),
    ] },
    { number: 706, title: "Night shift — Dec 2", url: "", issueState: "closed", createdAtMs: now - 27 * 3600e3, updatedAtMs: now - 20 * 3600e3, job: "nightly-audit", error: null, prs: [
      pr(700, "Tidy the toast stack", "pass", "", live("merged", "pass")),
      pr(701, "Fix rail flicker", "pass", "", live("merged", "pass")),
    ] },
    { number: 690, title: "Night shift — Nov 30", url: "", issueState: "closed", createdAtMs: now - 75 * 3600e3, updatedAtMs: 0, job: "", error: "This recap uses format version 2; this Klide reads version 1.", prs: [] },
  ],
};
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  transformCallback: (cb: unknown) => cb,
  invoke: async (cmd: string) => {
    if (cmd === "github_recaps") return list;
    if (cmd === "github_recap_merge") { await new Promise(r => setTimeout(r, 700)); return { approved: true, message: "Merged" }; }
    if (cmd === "github_recap_request_fix") { await new Promise(r => setTimeout(r, 400)); return "https://github.com/x"; }
    return null;
  },
};

function Toaster() {
  useNightShiftNotice(params.get("toast") ? "/Users/pierre/KLIDE" : null, () => {});
  return null;
}

ReactDOM.createRoot(document.getElementById("root")!).render(<>
  <NightShift workspaceRoot="/Users/pierre/KLIDE" onShowRuns={() => {}} onShowScheduled={() => {}} nightShiftNote="2 need fixes" />
  <Toaster />
  <ToastHost />
</>);
