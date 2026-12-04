import { terminalOutcome, type DurableMissionBundle, type DurableMissionTaskDispatch } from "../../agent/durableMissions";
import type { Msg } from "./types";

/** What `plan_mission` hands back, as the handler shaped it. */
export type PlanMissionReceipt = {
  missionId: string;
  title: string;
  route?: DurableMissionTaskDispatch;
  taskRoutes?: Record<string, DurableMissionTaskDispatch>;
};

export function parsePlanMissionReceipt(content: string): PlanMissionReceipt | null {
  try {
    const value = JSON.parse(content) as Record<string, unknown>;
    if (value?.action !== "plan" || typeof value.missionId !== "string") return null;
    const route = value.route as DurableMissionTaskDispatch | undefined;
    const proposals = value.taskRoutes;
    const taskRoutes = proposals && typeof proposals === "object" && !Array.isArray(proposals)
      ? Object.fromEntries(Object.entries(proposals).filter(([, proposal]) =>
        proposal && (proposal.workerKind === "delegate" || proposal.workerKind === "harness")
        && typeof proposal.provider === "string" && proposal.provider.trim()
        && typeof proposal.model === "string" && proposal.model.trim()
        && typeof proposal.requireDiffReview === "boolean"))
      : undefined;
    return {
      missionId: value.missionId,
      title: typeof value.title === "string" ? value.title : value.missionId,
      route: route && typeof route.provider === "string" && typeof route.model === "string" ? route : undefined,
      ...(taskRoutes ? { taskRoutes } : {}),
    };
  } catch {
    return null;
  }
}

/** Keep the completion message brief; evidence stays in the Mission panel. */
export function missionReportSummary(markdown: string): string {
  const sections = markdown.split(/^### /m);
  const title = sections[0].trim();
  const results = sections.slice(1).map(section => {
    const [heading, ...body] = section.split("\n");
    const answer = body.join("\n").split(/^Worker: /m)[0].trim();
    const excerpt = answer.length > 400 ? `${answer.slice(0, 397)}…` : answer;
    return `**${heading.trim()}**\n${excerpt}`;
  });
  return results.length ? `${title}\n\n${results.join("\n\n")}\n\nFull report and workers are in the Mission side panel.` : markdown;
}

/** Match persisted evidence to the accepted attempt, even if task titles repeat. */
export function missionWorkerEvidence(markdown: string, title: string, runId: string): string | null {
  const heading = `\n### ${title}\n`;
  const worker = `\nWorker: \`${runId}\``;
  const receipt = markdown.indexOf(worker);
  if (receipt < 0) return null;
  const start = markdown.lastIndexOf(heading, receipt);
  if (start < 0) return null;
  const end = markdown.indexOf("\n### ", receipt);
  return markdown.slice(start + heading.length, end < 0 ? undefined : end).trim();
}

/** Deliver only settled reports owned by this chat; durable text also dedups
 * transcript/history hydration where the local message marker was absent. */
export function appendMissionReports(messages: Msg[], bundles: DurableMissionBundle[], runId: string): Msg[] {
  let next = messages;
  for (const bundle of bundles) {
    const report = bundle.report;
    if (!report || bundle.mission.coordinatorRunId !== runId || terminalOutcome(bundle.events)?.event.type !== "mission_completed") continue;
    const summary = missionReportSummary(report.markdown);
    const existing = next.findIndex(msg => msg.role === "assistant" && (msg.missionReportId === bundle.mission.id || msg.content === report.markdown || msg.content === summary));
    if (existing >= 0) {
      const msg = next[existing];
      if (msg.role === "assistant" && (msg.content !== summary || msg.missionReportId !== bundle.mission.id)) {
        next = next.map((row, i) => i === existing ? { ...msg, content: summary, missionReportId: bundle.mission.id } : row);
      }
      continue;
    }
    next = [...next, { role: "assistant", content: summary, missionReportId: bundle.mission.id, ts: report.completedMs }];
  }
  return next;
}
