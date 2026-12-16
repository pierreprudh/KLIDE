import { Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { renderMarkdown, renderPlainLinks } from "./markdown";
import { primeWorkspaceIndex, setIndexedProject } from "../workspaceIndex";

const html = (text: string, streaming?: boolean) =>
  renderToStaticMarkup(<Fragment>{renderMarkdown(text, streaming ? { streaming } : undefined)}</Fragment>);

describe("fenced output", () => {
  it.each(["", "text", "plaintext", "txt", "console", "output", "log"])("does not syntax-colour %s logs", (lang) => {
    const out = html(`\`\`\`${lang}\n✔ returns an empty string for empty input (0.037541ms)\nℹ tests 6 ℹ pass 6 ℹ fail 0\n\`\`\``);
    expect(out).toContain("returns an empty string for empty input (0.037541ms)");
    expect(out).toContain("ℹ tests 6 ℹ pass 6 ℹ fail 0");
    expect(out).not.toContain("var(--code-");
    expect(out).not.toContain(">code</span>");
    expect(out).toContain('title="Copy text"');
  });
  it("keeps explicit source code highlighted", () => {
    const out = html("```javascript\nconst count = 6;\n```");
    expect(out).toContain("var(--code-keyword)");
    expect(out).toContain("var(--code-number)");
    expect(out).toContain('title="Copy code"');
  });
  it("keeps plain output escaped and intact", () => {
    const out = html("```text\n<script>alert('test')</script>\n  indented output\n```");
    expect(out).toContain("&lt;script&gt;");
    expect(out).not.toContain("<script>");
    expect(out).toContain("\n  indented output");
  });
});

describe("renderMarkdown streaming tail", () => {
  it("renders a finished message as plain text — no per-word spans", () => {
    expect(html("Pistachio is up 23% this month.")).not.toContain("ai-word-in");
  });

  it("wraps only the trailing plain-text run of the last block, one span per word", () => {
    const out = html("First paragraph.\n\nSales are **up** this month", true);
    const first = out.indexOf("First paragraph.");
    const spans = out.match(/class="ai-word-in"/g) ?? [];
    // "First paragraph." stays plain; " this month" → two word spans.
    expect(out.slice(0, first + 20)).not.toContain("ai-word-in");
    expect(spans).toHaveLength(2);
    expect(out).toContain('<span class="ai-word-in">this </span><span class="ai-word-in">month</span>');
  });

  it("keeps a word's key while the text grows, so the node survives the next batch", () => {
    const a = renderMarkdown("Sales are up", { streaming: true });
    const b = renderMarkdown("Sales are up this month", { streaming: true });
    const keys = (nodes: ReturnType<typeof renderMarkdown>) =>
      nodes.flatMap((n) => (typeof n === "string" ? [] : (n.props as { children: unknown[] }).children))
        .filter((c): c is { key: string } => typeof c === "object" && c !== null && "key" in c)
        .map((c) => c.key)
        .filter((k) => !k.endsWith("-caret"));
    expect(keys(b).slice(0, keys(a).length)).toEqual(keys(a));
  });

  it("draws the caret inside the line it marks, after the last word", () => {
    const out = html("First line\n\nstill typing", true);
    expect(out).toMatch(/<span class="ai-word-in">typing<\/span><span class="ai-caret"><\/span><\/div>$/);
  });

  it("draws no caret under a code block — the block is what grows", () => {
    expect(html("Look:\n\n```ts\nconst a = 1;\n```\n", true)).not.toContain("ai-caret");
    expect(html("Look:\n\n```ts\nconst a = 1;", true)).not.toContain("ai-caret");
  });

  it("draws no caret on a settled message", () => {
    expect(html("Done.")).not.toContain("ai-caret");
  });

  it("treats a list item the model is still typing as the tail", () => {
    const out = html("- done item\n- still typing", true);
    expect(out.match(/class="ai-word-in"/g)).toHaveLength(2);
    expect(out).toContain("done item</li>");
  });

  it("never animates prose that a code fence already closed off", () => {
    const out = html("Before the fence\n\n```ts\nconst a = 1;\n```", true);
    expect(out).not.toContain("ai-word-in");
  });
});

// The parse cache is what lets a settled message cost nothing on the ~28
// renders a second the panel does while a Run streams. Its two exclusions are
// deliberate: a streaming tail changes every tick, and a `renderTool` hook
// makes the output depend on the caller rather than the text.
describe("renderMarkdown parse cache", () => {
  it("hands back the same nodes for the same settled text", () => {
    const text = "Some **bold**, some `code`, and a [link](https://example.com).\n\n- one\n- two";
    const first = renderMarkdown(text);
    expect(renderMarkdown(text)).toBe(first);
    expect(renderMarkdown(text, {})).toBe(first);
  });

  it("parses distinct text distinctly", () => {
    expect(renderMarkdown("alpha")).not.toBe(renderMarkdown("beta"));
  });

  it("does not cache a streaming tail", () => {
    const text = "words still arriving";
    expect(renderMarkdown(text, { streaming: true })).not.toBe(renderMarkdown(text, { streaming: true }));
    // Once settled, the same text caches like any other.
    expect(renderMarkdown(text)).toBe(renderMarkdown(text));
  });

  it("does not cache a tool-marker render", () => {
    const text = "[tool: read_file src/App.tsx]";
    const renderTool = () => null;
    expect(renderMarkdown(text, { renderTool })).not.toBe(renderMarkdown(text, { renderTool }));
  });
});

describe("links in an answer", () => {
  it("linkifies a URL a model wrote as prose, reading as its name", () => {
    const out = html("The docs are at https://v2.tauri.app for this.");
    expect(out).toContain('href="https://v2.tauri.app"');
    expect(out).toContain("Tauri</a>");
    // The address is the hover, not the sentence.
    expect(out).toContain('title="https://v2.tauri.app"');
    expect(out).not.toContain(">https://v2.tauri.app<");
  });

  it("names a repo link after the repo, with GitHub's mark", () => {
    const out = html("Ported from https://github.com/tauri-apps/tauri here.");
    expect(out).toContain(">tauri</a>");
    expect(out).toContain("<svg");
  });

  it("keeps the words an author chose", () => {
    const out = html("See [the plain docs](https://example.com/guide) first.");
    expect(out).toContain(">the plain docs</a>");
    // No brand behind example.com, so no glyph under words that already read.
    expect(out).not.toContain("<svg");
  });

  it("leaves the sentence's punctuation outside the link", () => {
    const out = html("Read https://v2.tauri.app.");
    expect(out).toContain('href="https://v2.tauri.app"');
    expect(out).not.toContain('href="https://v2.tauri.app."');
    expect(out).toContain("</a>.");
  });

  it("leaves a mail address as itself, with no mark", () => {
    const out = html("Mail [someone](mailto:a@b.co) about it.");
    expect(out).toContain('href="mailto:a@b.co"');
    expect(out).not.toContain("<svg");
  });

  it("still renders a markdown link as its text, not twice", () => {
    const out = html("See [the docs](https://v2.tauri.app) first.");
    expect(out).toContain('href="https://v2.tauri.app"');
    expect(out).toContain(">the docs</a>");
    expect(out.match(/<a /g) ?? []).toHaveLength(1);
  });

  it("never opens the app webview onto the link", () => {
    expect(html("Read https://v2.tauri.app now.")).not.toContain('target="_blank"');
  });

  it("leaves a URL inside a code span alone", () => {
    const out = html("Run `curl https://v2.tauri.app` to check.");
    expect(out).not.toContain("<a ");
  });

  it("refuses a scheme that would run script in the app", () => {
    const out = html("Click [here](javascript:alert(1)) now.");
    expect(out).not.toContain("<a ");
    expect(out).toContain("here");
  });
});

describe("the links in your own message", () => {
  const plain = (text: string) =>
    renderToStaticMarkup(<Fragment>{renderPlainLinks(text)}</Fragment>);

  it("makes a pasted address clickable, spelled as it was pasted", () => {
    const out = plain(
      "https://huggingface.co/blog/harness-adapters-at-scale\nhttps://huggingface-hub-harness-adapters-live.hf.space/#training",
    );
    expect(out.match(/<a /g) ?? []).toHaveLength(2);
    expect(out).toContain('href="https://huggingface.co/blog/harness-adapters-at-scale"');
    // The person's own words: the path stays, unlike an answer's naked URL,
    // which reads as the name Klide gave it.
    expect(out).toContain(">https://huggingface.co/blog/harness-adapters-at-scale</a>");
  });

  it("keeps the sentence's punctuation outside the link", () => {
    const out = plain("Compare https://v2.tauri.app.");
    expect(out).toContain('href="https://v2.tauri.app"');
    expect(out).toContain("</a>.");
  });

  it("reads no Markdown into what they typed", () => {
    const out = plain("2 * 3 * 4 and `backticks` and **stars** stay literal");
    expect(out).not.toContain("<strong");
    expect(out).not.toContain("<code");
    expect(out).toContain("2 * 3 * 4 and `backticks` and **stars** stay literal");
  });

  it("leaves a scheme Klide will not open as plain text", () => {
    const out = plain("javascript:alert(1) is not a link");
    expect(out).not.toContain("<a ");
  });

  it("lets a pasted address break rather than push out of the bubble", () => {
    const out = plain("https://huggingface-hub-harness-adapters-live.hf.space/#training");
    expect(out).toContain("overflow-wrap:anywhere");
    expect(out).not.toContain("white-space:nowrap");
  });
});

describe("a path in an answer", () => {
  it("reads a rooted path as its last word and offers to show it", () => {
    const out = html("It's at `/Users/pierre/Documents/Onetraak` — not here.");
    expect(out).toContain("Open /Users/pierre/Documents/Onetraak");
    expect(out).toContain(">Onetraak</a>");
    expect(out).not.toContain(">/Users/pierre/Documents/Onetraak<");
  });

  it("opens a file this repository holds in the editor, not Finder", () => {
    primeWorkspaceIndex("/Users/pierre/Documents/Private/KIDE", [
      "src/App.tsx",
      "docs/MODEL_ROUTING.md",
    ]);
    const out = html("The rule is in `src/App.tsx` and written up in `docs/`.");
    expect(out).toContain("Open src/App.tsx in the editor");
    // A relative path keeps its folder — `App.tsx` alone is not the file.
    expect(out).toContain(">src/App.tsx</a>");
    expect(out).toContain("Open docs/ in the editor");
    setIndexedProject(null);
  });

  it("leaves a project's own file names as the code spans they are", () => {
    // An answer about another repository names a dozen of its files. None of
    // them resolves against the project Klide has open, and a paragraph of
    // accent would read as a link farm.
    const out = html(
      "a Python project (uv/`pyproject.toml`, `.venv`), on branch `dev`, last commit `d28f499` — a merge of `m6/orchestrator`. It has a `harness/` package, `skills/`, `deploy/`, `docs/` and a `CLAUDE.md`.",
    );
    expect(out).not.toContain("<a");
    expect(out.match(/<code/g) ?? []).toHaveLength(10);
  });

  it("leaves a command as the code span it is", () => {
    const out = html("Run `npm run tauri dev` to see it.");
    expect(out).toContain("<code");
    expect(out).not.toContain("<a");
  });

  it("renders markup nested inside emphasis — **`path`** is both", () => {
    const out = html("It's at **`/Users/pierre/Documents/Onetraak`** today.");
    expect(out).not.toContain("`");
    expect(out).toContain("<strong");
    expect(out).toContain(">Onetraak</a>");
  });
});
