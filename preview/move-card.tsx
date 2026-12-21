// The Move card, live: Move runs the steps on a timer, then offers Open in Klide.
// ?state=review|moving|done|failed starts it there; &theme=… picks the theme;
// &fail=1 makes Move stop halfway.
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/styles/tokens.css";
import { MoveCard, type MoveCardState, type MoveStep } from "../src/components/MoveCard";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "klide-light";
const start: Record<string, MoveCardState> = {
  review: { kind: "review" },
  moving: { kind: "moving", step: "history" },
  done: { kind: "done" },
  failed: { kind: "failed", error: "Can't reach klide-vps. ssh: connect to host 100.64.0.2 port 22: Operation timed out" },
};

function Demo() {
  const [state, setState] = useState<MoveCardState>(start[params.get("state") ?? ""] ?? start.review);
  const timers = useRef<number[]>([]);
  const later = (fn: () => void, ms: number) => { timers.current.push(window.setTimeout(fn, ms)); };
  const run = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    const steps: MoveStep[] = ["files", "history", "start"];
    // &fail=1 stops the move halfway, to watch the error arrive.
    const fail = params.get("fail") === "1";
    steps.slice(0, fail ? 2 : 3).forEach((step, i) => later(() => setState({ kind: "moving", step }), i * 1700));
    later(() => setState(fail ? start.failed : { kind: "done" }), (fail ? 2 : 3) * 1700);
  };
  return (
    <div style={{ background: "var(--bg)", minHeight: "100vh", display: "grid", placeItems: "center" }}>
      <MoveCard inline provider="claude-code" title="Yo remember the word watermelon" project="/Users/you/Code/klide"
        machine="klide-vps" stats={{ messages: 18, context: 64_300, bytes: 14_200_000 }} state={state} onMove={run} onCancel={() => setState({ kind: "review" })} onOpen={() => setState({ kind: "review" })} />
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<Demo />);
