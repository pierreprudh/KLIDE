import type { Msg } from "./types";
import { visibleProse } from "./toolRuns";

export type ResponseCost = { costUsd: number; calls: number };

export type ResponseStats = {
  meta?: Extract<Msg, { role: "assistant" }>["meta"];
  responseCost?: ResponseCost;
};

/** All known model costs behind an answer, including folded tool steps.
 * Keep per-call metadata intact: the conversation total sums those originals,
 * never these derived totals. Manual compaction has its own visible charge. */
export function responseCosts(msgs: Msg[]): Map<number, ResponseCost> {
  return new Map([...responseStats(msgs)].flatMap(([index, stats]) =>
    stats.responseCost ? [[index, stats.responseCost]] : [],
  ));
}

export function responseStats(msgs: Msg[]): Map<number, ResponseStats> {
  const totals = new Map<number, ResponseStats>();
  let meta: ResponseStats["meta"];
  let startedAt: number | undefined;
  let costUsd = 0;
  let calls = 0;
  let last = -1;
  const flush = (index = last, endedAt?: number) => {
    const elapsed = startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt
      ? endedAt - startedAt
      : undefined;
    if (index >= 0 && (meta || calls > 0 || elapsed !== undefined)) {
      totals.set(index, {
        meta: meta ?? (elapsed !== undefined ? { ms: elapsed } : undefined),
        responseCost: calls > 0 ? { costUsd, calls } : undefined,
      });
    }
    meta = undefined;
    startedAt = undefined;
    costUsd = 0;
    calls = 0;
    last = -1;
  };
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === "user" && m.queueState === "queued") continue;
    if (m.role === "user" || (m.role === "system" && (m.observer || m.workerReport || m.compaction?.source === "manual"))) {
      flush();
      startedAt = m.ts;
    }
    if (m.role === "system" && (m.runError || m.runInterrupted || m.runStopped)) {
      const answer = msgs[last];
      const hasFooter = answer?.role === "assistant" && answer.meta && !answer.toolCalls?.length && visibleProse(answer);
      if (hasFooter) flush();
      else flush(i, m.ts);
      continue;
    }
    if (m.role === "assistant") {
      last = i;
      meta = m.meta ?? meta;
      if (m.meta?.costUsd !== undefined) {
        costUsd += m.meta.costUsd;
        calls++;
      }
    } else if (m.role === "system" && m.compaction?.source !== "manual" && m.compaction?.costUsd !== undefined) {
      costUsd += m.compaction.costUsd;
      calls++;
    }
  }
  flush();
  return totals;
}
