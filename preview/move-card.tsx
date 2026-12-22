// The Move card, live: Move runs the steps on a timer, then offers Open in Klide.
// ?state=review|checking|updating|offer|verifying|moving|done|already|failed|tailscale starts it there. &theme=… picks the theme.
// &provider=… selects any CLI in the mobility registry.
// ?fail=tailscale simulates a missing peer on the first attempt and recovery on retry.
// &fail=1 makes Move stop halfway.
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/styles/tokens.css";
import { MoveCard, type MoveCardState, type MoveStep } from "../src/components/MoveCard";
import { REMOTE_AGENTS } from "../src/ipc/machines";
import { delegateLabel } from "../src/delegates";
import { tailscaleError } from "../src/moveNetwork";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "klide-light";
const machine = "klide-vps";
const provider = REMOTE_AGENTS.find(id => id === params.get("provider")) ?? "hermes";
const network = tailscaleError(machine, "notVisible");
const start: Record<string, MoveCardState> = {
  review: { kind: "review" },
  moving: { kind: "moving", step: "history" },
  checking: { kind: "checking" },
  updating: { kind: "updating" },
  verifying: { kind: "verifying" },
  offer: { kind: "offer", label: delegateLabel(provider) },
  done: { kind: "done" },
  already: { kind: "already" },
  failed: { kind: "failed", error: "Can't reach klide-vps. ssh: connect to host 100.64.0.2 port 22: Operation timed out" },
  tailscale: { kind: "failed", error: network },
};

function Demo() {
  const [state, setState] = useState<MoveCardState>(start[params.get("state") ?? ""] ?? start.review);
  const projectless = params.get("scope") === "general";
  const [general, setGeneral] = useState(projectless);
  const timers = useRef<number[]>([]);
  const later = (fn: () => void, ms: number) => { timers.current.push(window.setTimeout(fn, ms)); };
  const run = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    if (params.get("fail") === "tailscale" && state.kind === "review") {
      setState({ kind: "moving", step: "files" });
      later(() => setState(start.tailscale), 1000);
      return;
    }
    const steps: MoveStep[] = ["files", "history", "start"];
    // &fail=1 stops the move halfway, to watch the error arrive.
    const fail = params.get("fail") === "1";
    steps.slice(0, fail ? 2 : 3).forEach((step, i) => later(() => setState({ kind: "moving", step }), i * 1700));
    later(() => setState(fail ? start.failed : { kind: "done" }), (fail ? 2 : 3) * 1700);
  };
  return (
    <div style={{ background: "var(--bg)", minHeight: "100vh", display: "grid", placeItems: "center" }}>
      <MoveCard inline provider={provider} title="Continue this conversation on the VPS" project={projectless ? "General" : "/Users/you/Code/Klide"}
        general={general} onToggleGeneral={projectless ? undefined : () => setGeneral(!general)}
        machine={machine} stats={{ messages: 47, context: 64_300, bytes: general ? undefined : 14_200_000 }} state={state} onMove={run} onCancel={() => setState({ kind: "review" })} onOpen={() => setState({ kind: "review" })} />
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<Demo />);
