import type { ReactNode } from "react";
import { renderPlainLinks } from "../markdown";

/** A transcript shortcut opens the existing side chat without resending text. */
export function SideQuestionText({ text, onOpen }: { text: string; onOpen: () => void }) {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(/(^|[\s(])\/btw(?=$|[\s.,!?;:)\]])/g)) {
    const start = match.index + match[1].length;
    // The words between two shortcuts are the person's own — kept as typed,
    // with any address in them a link, exactly as in the bubble this stands in.
    parts.push(...renderPlainLinks(text.slice(end, start), `btw-${end}`));
    parts.push(<button key={start} type="button" className="klide-btw-inline" title="Open side question" onClick={onOpen}>/btw</button>);
    end = start + 4;
  }
  parts.push(...renderPlainLinks(text.slice(end), `btw-${end}`));
  return <>{parts}</>;
}
