import { Fragment, useMemo } from "react";
import { githubParts } from "../../githubMarkdown";
import { ChevronIcon } from "../../icons";
import { renderMarkdown } from "../markdown";

/** What someone wrote on GitHub, folded sections included. */
export function GithubMarkdown({ text }: { text: string }) {
  const parts = useMemo(() => githubParts(text), [text]);
  return <>{parts.map((part, i) => part.summary === undefined
    ? <Fragment key={i}>{renderMarkdown(part.body)}</Fragment>
    : <details key={i} className="klide-disclosure" style={{ margin: "8px 0" }}>
        <summary style={{ color: "var(--fg-strong)" }}>
          <span className="klide-disclosure-chevron" aria-hidden><ChevronIcon size={11} style={{ transform: "rotate(-90deg)" }} /></span>
          {part.summary}
        </summary>
        <div style={{ paddingTop: 6 }}><GithubMarkdown text={part.body} /></div>
      </details>)}</>;
}
