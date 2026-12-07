import type { AgentAttachment } from "./types";
import type { BotMention, MentionWorkspace } from "../ipc/klideBot";
import { klideBotLook } from "../ipc/klideBot";

export async function prepareMentionTurn(mention: BotMention) {
  const workspace = await klideBotLook(mention);
  return { workspace, turn: klideBotLookTurn(mention, workspace) };
}

export function mentionAsk(body: string): string {
  return body.replace(/@klide-bot\b[,:]?\s*/gi, "").replace(/\s+/g, " ").trim();
}

export function klideBotLookTurn(m: BotMention, ws: MentionWorkspace): { text: string; attachment: AgentAttachment } {
  const full = mentionAsk(m.body);
  const ask = full.length > 300 ? `${full.slice(0, 299)}…` : full;
  return {
    text: `Look into PR #${m.prNumber} “${ws.title}” (${ws.url}). @${m.author} asked: “${ask}”. Investigate the code and explain your findings before making changes. Do not post a GitHub reply or push commits.`,
    attachment: { path: `PR #${m.prNumber} thread.md`, content: ws.context },
  };
}

/** The opening turn read back as facts, so the conversation draws it as a
 *  PR card (`MentionCard`). `klideBotLookTurn` owns the format. */
export type MentionTurn = { author: string; number: number; title: string; url: string; ask: string };

const TURN = /^Look into PR #(\d+) “(.*)” \((https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+)\)\. @(\S+) asked: “([\s\S]*)”\. Investigate the code and explain your findings before making changes\. Do not post a GitHub reply or push commits\.$/;

export function parseMentionTurn(text: string): MentionTurn | null {
  const m = TURN.exec(text);
  return m ? { number: Number(m[1]), title: m[2], url: m[3], author: m[4], ask: m[5] } : null;
}
