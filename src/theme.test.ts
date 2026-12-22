import { expect, it } from "vitest";
// @ts-expect-error node:fs is a nodejs module, and Vitest empties CSS imports
import { readFileSync } from "node:fs";
import { EDITOR_SIGNALS, THEMES } from "./theme";

const css: string = readFileSync("src/styles/tokens.css", "utf8");

/** A token's value in one theme's block, or the default theme's. */
function token(theme: string, name: string): string | undefined {
  const block = (selector: string) =>
    `\n${css}`.split(`\n${selector} {`).slice(1).map((rest) => rest.split("\n}")[0]).join("\n");
  // The CSS calls this theme by its older name.
  const own = block(`:root[data-theme="${theme === "cursor-dark" ? "dark" : theme}"]`);
  const find = (text: string) => new RegExp(`--${name}:\\s*(#\\w+)`).exec(text)?.[1];
  return find(own) ?? find(block(":root"));
}

it.each(THEMES.map((theme) => theme.id))("%s: the editor's signal colours are the theme's tokens", (id) => {
  expect(EDITOR_SIGNALS[id]).toEqual({
    danger: token(id, "danger"),
    warning: token(id, "warning"),
    accent: token(id, "accent"),
  });
});
