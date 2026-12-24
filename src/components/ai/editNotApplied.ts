import type { AgentEvent } from "../../agent/types";
import { notify } from "../../toast";

/** The edits already spoken for: a Run's events can reach the window twice (a
 *  follower beside the channel, a card in two places). */
const told = new Set<string>();

/** An edit's card closes on Apply whether or not the edit landed. When it did
 *  not (the file changed while the card waited), say so, once. Call it with
 *  live events only: an old Run's news is not news. */
export function sayEditNotApplied(event: AgentEvent): void {
  if (event.type !== "diff_resolved" || event.decision.behavior !== "apply" || !event.decision.notApplied) return;
  if (told.has(event.proposalId)) return;
  told.add(event.proposalId);
  notify(`Edit not applied: ${event.decision.notApplied}`, { tone: "warn", duration: 0 });
}
