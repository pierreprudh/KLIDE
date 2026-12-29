// What a big conversation shows for the moment it takes to draw.
//
// A switch to a long thread (hundreds of tool rows, long answers) used to
// freeze on the old conversation until the new one had rendered. Now the
// switch paints this at once — the shape of a conversation, a question and an
// answer or two, shimmering — and the real transcript replaces it a frame or
// two later, rendered in a transition React can interrupt. The shapes follow
// the transcript's own layout: your message on the right, Kit's on the left.

import type { CSSProperties } from "react";

/** Above this many rows in the visible window a thread is drawn behind a skeleton. */
export const HEAVY_TRANSCRIPT_ROWS = 40;
/** …or above this much text. */
export const HEAVY_TRANSCRIPT_CHARS = 40_000;

export function isHeavyTranscript(rows: number, chars: number): boolean {
  return rows > HEAVY_TRANSCRIPT_ROWS || chars > HEAVY_TRANSCRIPT_CHARS;
}

const bar = (width: string, delay: number, extra?: CSSProperties): CSSProperties => ({
  width,
  height: 10,
  borderRadius: 6,
  ["--shimmer-delay" as string]: `${delay}ms`,
  ...extra,
});

function Exchange({ step, answer }: { step: number; answer: readonly string[] }) {
  const d = step * 90;
  return (
    <div style={{ display: "grid", gap: 14 }}>
      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <div className="klide-skeleton" style={bar("38%", d, { height: 34, borderRadius: "var(--radius-xl)" })} />
      </div>
      <div style={{ display: "grid", gap: 9, paddingLeft: 26, position: "relative" }}>
        <div className="klide-skeleton" style={{ position: "absolute", left: 0, top: -2, width: 16, height: 16, borderRadius: 999 }} />
        {answer.map((w, i) => (
          <div key={i} className="klide-skeleton" style={bar(w, d + 40 * (i + 1))} />
        ))}
      </div>
    </div>
  );
}

export function TranscriptSkeleton() {
  return (
    <div
      className="klide-transcript-skeleton"
      role="status"
      aria-label="Loading conversation"
      style={{ display: "grid", gap: 34, alignContent: "end", minHeight: "100%", maxWidth: 760, margin: "0 auto", padding: "8px 0 4px" }}
    >
      <Exchange step={0} answer={["92%", "86%", "64%"]} />
      <Exchange step={1} answer={["88%", "94%", "78%", "41%"]} />
      <Exchange step={2} answer={["90%", "72%"]} />
    </div>
  );
}
