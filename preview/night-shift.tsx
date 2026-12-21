// Mission Control › Night shift. ?scans for setup, ?report for a remote report, ?recaps for pull requests.
//   http://localhost:1420/preview/night-shift.html   ?theme=dark   ?state=empty
//   ?toast=1 also fires the morning toast through the real hook.
import type { Schedule } from "../src/agent/schedules";
import type { toStartRunRequest } from "../src/agent/client";
import { scanDraft } from "../src/nightScans";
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
const root = params.has("global") ? "/Users/pierre/token-usage-island" : "/Users/pierre/KLIDE";
const machine = { id: "linux", label: "Build server", sshHost: "fixture.invalid" };
const mini = { id: "mac-mini", label: "Dev mini", sshHost: "mini.invalid" };
const remote: Schedule = {
  ...scanDraft(["architecture"], ""), id: "night", provider: params.has("kit") ? "openai" : "codex", model: params.has("kit") ? "gpt-4.1" : "gpt-5.4", mode: "plan",
  target: { kind: "remote", machine_id: machine.id }, sourceRoot: params.has("unmapped") ? undefined : params.has("global") ? "/Users/pierre/KIDE" : root, workspaceRoot: "/home/build/KLIDE",
  dueAt: now + 20 * 3600000, intervalMs: 86400000, runId: "report-1", activeRunId: params.has("running") ? "report-1" : null, status: params.has("running") ? "running" : "pending", error: null,
};
let checks = 0;
const calls: { cmd: string; args: Record<string, unknown> }[] = [];
let saved: Schedule | undefined = params.has("local") ? {
  ...remote, target: { kind: "local" }, id: "mac", workspaceRoot: root, sourceRoot: undefined, runId: "local-report",
} : undefined;
Object.assign(window, {
  scanCalls: calls,
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
  __TAURI_INTERNALS__: {
  transformCallback: (cb: unknown) => cb, unregisterCallback() {},
  invoke: async (cmd: string, args: Record<string, unknown>) => {
    if (cmd.startsWith("agent_schedule")) calls.push({ cmd, args });
    if (cmd === "machines_list") return params.has("mini") ? [machine, mini] : [machine];
    if (cmd === "plugin:dialog|open") return params.has("cancel") ? null : "/Users/pierre/checkout";
    if (cmd === "machine_check") {
      if (args.id === mini.id) return { ...mini, target: { os: "macos", arch: "aarch64" }, setup: { connection: "connected" } };
      checks++;
      if (params.has("offline")) throw Error("The machine is offline.");
      return { ...machine, ready: true, checkout: remote.workspaceRoot, target: { os: "linux", arch: "x86_64" },
        setup: { host: "ready", connection: "connected", clock: params.has("stopped") ? "stopped" : "running",
          scheduleReports: !params.has("old"), apiKeys: params.has("no-keys") ? [] : ["openai", "deepseek"],
          agents: [
            { id: "codex", version: "1", signedIn: true, accountHint: checks > 1 && params.has("changed") ? "Different account" : "ChatGPT · Personal", models: ["gpt-5.4", "gpt-5.3-codex"] },
            { id: "claude-code", version: "2", signedIn: true },
            { id: "opencode", version: "2", signedIn: false },
          ] } };
    }
    if (cmd === "agent_schedule_list_machine") {
      const problem = document.documentElement.dataset.readError ?? params.get("readError");
      if (args.machineId === mini.id || problem === "helper") throw Error("Update the helper on " + args.machineId + " to schedule runs there (Settings › Machines)");
      if (problem === "timeout") throw Error("Couldn't reach Build server: ssh: connect to host fixture.invalid port 22: Operation timed out");
      if (problem === "reply") throw Error("Build server did not answer about its schedules");
      return saved?.target.kind === "remote" ? [saved] : params.has("report") ? [remote] : [];
    }
    if (cmd === "agent_schedule_list") return saved?.target.kind === "local" ? [saved] : [];
    if (cmd === "agent_schedule_create") {
      const request = args.request as ReturnType<typeof toStartRunRequest>;
      saved = { ...remote, id: "created", name: String(args.name), provider: request.provider, model: request.model, target: args.target as Schedule["target"],
        workspaceRoot: request.workspaceRoot ?? null, sourceRoot: undefined,
        text: request.initialText, mode: request.mode, runId: null, dueAt: Number(args.dueAt), intervalMs: args.intervalMs as number | null };
      return saved;
    }
    if (cmd === "agent_schedule_action" && saved && args.id === saved.id && args.action === "run_now") {
      saved = { ...saved, status: "running", activeRunId: "local-1", runId: "local-1" };
      return;
    }
    if (cmd === "agent_schedule_history") {
      if (args.machineId !== machine.id || args.id !== remote.id) return [];
      return Array.from({ length: params.has("many") ? 16 : 3 }, (_, i) => {
        const startedAt = remote.dueAt - (i + 1) * 86400000;
        const status = i === 0 && params.has("interrupted") ? "failed" : i === 0 && remote.activeRunId ? "running" : "completed";
        return { runId: "report-" + (1 - i), startedAt, finishedAt: status === "running" ? null : startedAt + (42 + i * 7) * 60000, status, target: remote.target };
      }).reverse();
    }
    if (cmd === "agent_schedule_report") {
      if (args.id === "mac" && args.runId === "local-report" && args.machineId === null) return "Local findings";
      if (args.id !== remote.id || args.machineId !== machine.id) throw Error("Wrong scan");
      if (args.runId === "report-0") return "Previous findings";
      if (String(args.runId).startsWith("report--")) return "Archived findings " + String(args.runId).slice(8);
      if (args.runId !== remote.runId) throw Error("Wrong run");
      if (params.has("interrupted")) throw Error("The scan was interrupted.");
      return "## Share one schedule reader\n\n**Strong** · `src/components/Scheduled.tsx` and `src/components/NightScans.tsx`\n\nTwo views need the same live events. Let one hook reconcile revisions so a slow read cannot overwrite a pause.\n\n| Before | After |\n| --- | --- |\n| Separate listeners | One shared hook |\n\n**Verify** by replaying a late read after a pause.";
    }
    if (cmd === "read_text_file") throw Error("No workspace rules in fixture");
    if (cmd === "plugin:event|listen") return 1;
    if (cmd === "ai_provider_models" && args.provider === "openai") return ["gpt-4.1", "gpt-4.1-mini"];
    if (cmd === "ai_provider_models" || cmd === "harness_source_models") return ["gpt-5.4"];
    if (cmd === "harness_source_support") return { supported: true };
    if (cmd === "ai_subscription_status") return { installed: true, authenticated: true };
    if (cmd === "plugin:opener|open_url") {
      notify("This demo uses sample changes. In Klide, the link opens GitHub.", { tone: "info" });
      return;
    }
    if (cmd === "agent_worker_statuses") return [];
    if (cmd === "github_recaps") return structuredClone(list);
    if (cmd === "github_recap_merge") {
      await new Promise(r => setTimeout(r, 400));
      // In the batch example GitHub queues #714 and immediately merges #711.
      if (args.number === 711) list.recaps[0].prs[0].live = live("merged", "pass");
      return;
    }
    if (cmd === "github_recap_request_fix") { await new Promise(r => setTimeout(r, 400)); return "https://github.com/x"; }
    return [];
  },
}});

function Preview() {
  const [request, setRequest] = useState<RecapTarget | null>(
    params.has("recaps") || params.has("batch") ? { repo: list.repo, recap: null } : null,
  );
  const note = useNightShiftNotice(params.has("toast") ? root : null, setRequest);
  return <>
    <NightShift workspaceRoot={params.has("no-workspace") ? null : root} defaultProvider="codex" defaultModel="gpt-5.4"
      onDiscussReport={(text, project) => {
        document.documentElement.dataset.discussProject = project;
        document.title = text.startsWith("## Share one schedule reader") ? "Discuss report-1" : text;
      }}
      harnessSettings={{}} onOpenRun={id => { document.title = "Opened " + id; }} navigation={{ onChange: openMissionPreview, nightShiftNote: list.recaps.length ? note ?? "2 PRs need fixes" : undefined }} request={request} />
    <ToastHost />
  </>;
}

ReactDOM.createRoot(document.getElementById("root")!).render(<Preview />);
