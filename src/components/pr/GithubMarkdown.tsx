import { Fragment, useMemo } from "react";
import { githubParts } from "../../githubMarkdown";
import { ChevronIcon } from "../../icons";
import { renderMarkdown } from "../markdown";
import "./githubMarkdown.css";

/** What someone wrote on GitHub, folded sections included, set as a page. */
export function GithubMarkdown({ text }: { text: string }) {
  const parts = useMemo(() => githubParts(text), [text]);
  return <div className="klide-gh">{parts.map((part, i) => part.summary === undefined
    ? <Fragment key={i}>{renderMarkdown(part.body)}</Fragment>
    : <details key={i} className="klide-disclosure">
        <summary>
          <span className="klide-disclosure-chevron" aria-hidden><ChevronIcon size={11} style={{ transform: "rotate(-90deg)" }} /></span>
          {part.summary}
        </summary>
        <GithubMarkdown text={part.body} />
      </details>)}</div>;
}
