// Browser fixture for proposing and approving a Mission in a normal chat.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/700.css";
import "@fontsource/monaspace-neon/400.css";
import "../src/styles/tokens.css";
import { MissionCard } from "../src/components/ai/MissionCard";
import { SubagentTray } from "../src/components/ai/SubagentTray";
import type { TraySubagent } from "../src/components/ai/turnSubagents";
import type { DurableMissionBundle, DurableMissionTaskDispatch } from "../src/agent/durableMissions";

const route: DurableMissionTaskDispatch = { workerKind: "delegate", provider: "claude-code", model: null, requireDiffReview: true };
const specs = [
  { id: "export", title: "Build the CSV export", description: "Serialize report rows with escaped values and download a CSV.", criteria: "CSV contains the expected rows and escapes commas and quotes.", dependencies: [] },
  { id: "button", title: "Add the export button", description: "Add the button to the reports toolbar using the agreed export action.", criteria: "The toolbar exposes a labeled Export CSV button.", dependencies: [] },
  { id: "verify", title: "Verify the complete flow", description: "Check that the button downloads a valid CSV after both changes are accepted.", criteria: "The downloaded file contains the rows shown in the report.", dependencies: ["export", "button"] },
];
type MissionEvent = DurableMissionBundle["events"][number]["event"];

function makeBundle(): DurableMissionBundle {
  return {
    mission: { schemaVersion: 1, id: "preview", title: "Add CSV export", intent: "Let users download their report as CSV.", mode: "goal", taskIds: specs.map(({ id }) => id), createdMs: 1, updatedMs: 1 },
    tasks: specs.map(({ id, title, description, criteria, dependencies }) => ({
      schemaVersion: 1, missionId: "preview", id, title, bodyMarkdown: description,
      phase: id === "verify" ? "Verify" : "Build", mode: "goal", risk: "low", writesFiles: id !== "verify",
      dependencies, acceptanceCriteria: [criteria], needsRepoWideContext: false, needsStrongReasoning: false,
      needsDelegateCli: true, needsVisualReview: false, createdMs: 1, updatedMs: 1,
    })),
    events: [{ schemaVersion: 1, missionId: "preview", seq: 1, ts: 1, event: { type: "mission_created" } }],
  };
}

document.documentElement.dataset.theme = new URLSearchParams(location.search).get("theme") ?? "dark";

function Preview() {
  const [approved, setApproved] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [showGraph, setShowGraph] = useState(false);
  const [editing, setEditing] = useState(false);
  const [revision, setRevision] = useState(0);
  const [bundle, setBundle] = useState(makeBundle);
  const append = (event: MissionEvent) => bundle.events.push({ schemaVersion: 1, missionId: "preview", seq: bundle.events.length + 1, ts: Date.now(), event });

  Object.assign(window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any>) => {
    if (command === "mission_list") return structuredClone([bundle]);
    if (command === "custom_provider_list" || command === "ai_provider_model_meta" || command === "ai_list_models") return [];
    if (command === "mission_save_task") {
      bundle.tasks = bundle.tasks.map((task) => task.id === args.input.id ? { ...task, ...args.input } : task);
      append({ type: "task_updated", taskId: args.input.id });
      return structuredClone(bundle);
    }
    if (command === "mission_approve") {
      for (const task of bundle.tasks) task.dispatch = args.input.tasks.find((dispatch: { taskId: string }) => dispatch.taskId === task.id);
      append({ type: "plan_approved" });
      append({ type: "attempt_attached", taskId: "export", runId: "preview-export" });
      setApproved(true);
      return structuredClone(bundle);
    }
    throw new Error(`Preview does not implement ${command}`);
  } } });

  const workers: TraySubagent[] = [{
    id: "export", provider: "claude-code", kind: "Implementer",
    task: bundle.tasks[0].title, status: "running", activity: "Reading the report data model",
    nested: [{ type: "observed_tool_call", runId: "preview-export", toolCallId: "read", provider: "claude-code",
      name: "Read", input: { file_path: "src/reports/model.ts" }, summary: "Read report model", ts: Date.now() }],
  }];
  const reset = () => {
    setBundle(makeBundle());
    setApproved(false);
    setDismissed(false);
    setShowGraph(false);
    setEditing(false);
    setRevision((value) => value + 1);
  };

  return <main className="proposal">
    <header><span>Reports <span className="muted">/</span> Chat</span><button className="quiet" onClick={reset}>Reset preview</button></header>
    <section className="conversation" aria-label="Conversation">
      <div className="prompt">Add CSV export to the reports page.</div>
      <p>{dismissed ? "Okay. We can keep working here in the chat." : "I’d split the export and the button into separate tasks, then verify the download once both changes are accepted."}</p>
      {!dismissed && <section className="todo" aria-label="Mission proposal">
        <div className="muted">{approved ? "Mission approved" : "Proposed Mission"}</div>
        <h2>{bundle.mission.title}</h2>
        <ul>{bundle.tasks.map((task, index) => <li key={task.id}>
          <span aria-hidden="true">{approved && index === 0 ? "◉" : "☐"}</span>
          <div>
            {editing ? <input aria-label={`Task ${index + 1}`} defaultValue={task.title} form="mission-edit" name={task.id} required /> : task.title}
            {task.dependencies.length > 0 && <small className="muted">After both changes are accepted</small>}
            {approved && index === 0 && <small className="muted">Running · Claude Code</small>}
          </div>
        </li>)}</ul>
        <div className="actions">
          {!approved && (editing ? <form id="mission-edit" onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            bundle.tasks = bundle.tasks.map((task) => ({ ...task, title: String(data.get(task.id) ?? task.title).trim() || task.title }));
            setRevision((value) => value + 1);
            setEditing(false);
          }}><button className="approve">Save plan</button> <button type="button" className="quiet" onClick={() => setEditing(false)}>Cancel</button></form> : <>
            <button className="approve" onClick={() => {
              for (const task of bundle.tasks) task.dispatch = route;
              append({ type: "plan_approved" });
              append({ type: "attempt_attached", taskId: "export", runId: "preview-export" });
              setShowGraph(false);
              setApproved(true);
            }}>Approve and run</button>
            <button className="quiet" onClick={() => { setShowGraph(false); setEditing(true); }}>Edit plan</button>
            <button className="quiet" onClick={() => setDismissed(true)}>Dismiss</button>
          </>)}
          {!editing && <button className="quiet" aria-expanded={showGraph} onClick={() => setShowGraph(!showGraph)}>{showGraph ? "Hide dependencies" : "View dependencies"}</button>}
        </div>
        {showGraph && <MissionCard key={revision} workspaceRoot="/preview" receipt={{ missionId: "preview", title: bundle.mission.title, route }} />}
      </section>}

    </section>
    <section className="composer" aria-label="Composer">
      {approved && <>
        <SubagentTray key={revision} subagents={workers} />

        <div className="muted queue">Queued · {bundle.tasks[1].title} · {bundle.tasks[2].title}</div>
      </>}
      <div className="klide-composer-surface">
        <textarea key={revision} aria-label="Message Kit" placeholder="Message Kit…" />
      </div>
    </section>
  </main>;
}

createRoot(document.getElementById("root")!).render(<Preview />);
