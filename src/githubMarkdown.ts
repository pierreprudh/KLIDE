// GitHub's Markdown is Markdown with HTML in it: folded sections, task boxes,
// comments a template left behind. Klide's renderer takes plain Markdown, so
// this turns the one into the other. Nothing here ever becomes HTML: a tag
// Klide does not know is dropped and its words stay.

/** One block of plain Markdown (a paragraph, a list, some code), or a folded
 *  section when it has a summary. */
export type GithubPart = { body: string; summary?: string };

const FENCE = /^( *)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ *\2[`~]*[ \t]*$|(?![\s\S]))/gm;
const INLINE_CODE = /`[^`\n]+`/g;
const TAG = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi;

export function githubParts(text: string): GithubPart[] {
  // Code is set aside first: what it says about tags and boxes is code.
  const code: string[] = [];
  const aside = (found: string) => `\u0000${code.push(found) - 1}\u0000`;
  const back = (part: string) => part.replace(/\u0000(\d+)\u0000/g, (_, n: string) => code[Number(n)] ?? "");
  const prose = text.replace(/\u0000/g, "").replace(/\r\n?/g, "\n").replace(FENCE, aside).replace(INLINE_CODE, aside)
    .replace(/<!--[\s\S]*?(?:-->|(?![\s\S]))/g, "");

  const parts: GithubPart[] = [];
  const push = (body: string, summary?: string) => {
    if (summary !== undefined) parts.push({ body: back(body).trim(), summary: back(tidy(summary)).replace(/\s+/g, " ").trim() || "Details" });
    else for (const block of tidy(body).split(/\n[ \t]*\n/)) if (block.trim()) parts.push({ body: back(block).replace(/^\n+|\s+$/g, "") });
  };

  // Only the outermost fold is cut here; what is inside is read when it is drawn.
  let depth = 0, from = 0, inside = 0;
  for (const tag of prose.matchAll(/<(\/?)details\b[^>]*>/gi)) {
    if (!tag[1]) {
      if (depth++ === 0) { push(prose.slice(from, tag.index)); inside = tag.index + tag[0].length; }
    } else if (depth > 0 && --depth === 0) {
      fold(prose.slice(inside, tag.index));
      from = tag.index + tag[0].length;
    }
  }
  if (depth > 0) fold(prose.slice(inside)); else push(prose.slice(from));
  return parts;

  function fold(body: string) {
    const summary = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(body);
    push(summary ? body.slice(0, summary.index) + body.slice(summary.index + summary[0].length) : body, summary?.[1] ?? "");
  }
}

function tidy(prose: string): string {
  const attribute = (tag: string, name: string) => new RegExp(`\\b${name}=["']([^"']*)["']`, "i").exec(tag)?.[1];
  return prose
    // Klide's renderer knows three heading levels, two bullets and flat task lists.
    .replace(/^#{4,6}(?= )/gm, "###")
    .replace(/^([ \t]*)\+ /gm, "$1- ")
    .replace(/^[ \t]*(?:[-*]|\d+\.) \[( |x|X)\] /gm, (_, done: string) => `- [${done.toLowerCase()}] `)
    // Items with air between them are still one list.
    .replace(/^([ \t]*(?:[-*]|\d+\.) [^\n]*)\n(?:[ \t]*\n)+(?=[ \t]*(?:[-*]|\d+\.) )/gm, "$1\n")
    // A badge is a picture inside a link: the link is the part that says something.
    .replace(/\[!\[([^\]]*)\]\([^)]*\)\]\(([^)\s]+)\)/g, (_, alt: string, url: string) => `[${alt || "Link"}](${url})`)
    .replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, alt: string, url: string) => `[${alt || "Image"}](${url})`)
    .replace(/<img\b[^>]*>/gi, (tag) => { const src = attribute(tag, "src"); return src ? `[${attribute(tag, "alt") || "Image"}](${src})` : ""; })
    .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, (tag, words: string) => { const href = attribute(tag, "href"); return href && words.trim() ? `[${words.replace(TAG, "").trim()}](${href})` : words; })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(TAG, "");
}
