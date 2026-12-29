import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Exercise the shipped token values, not copies of the palette in the test.
const css = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");
function declarations(block) {
  return Object.fromEntries(Array.from(block.matchAll(/(--[\w-]+):\s*([^;]+);/g), m => [m[1], m[2].trim()]));
}
const defaults = declarations(css.match(/:root\s*\{([\s\S]*?)\n\}/)[1]);
function tokens(theme) {
  // A theme can have more than one block (Cerulean does): read them all, but
  // not the rules that only use the theme to reach a component.
  const blocks = css.matchAll(new RegExp(`:root\\[data-theme="${theme}"\\](?:,[^{]*)?\\s*\\{([^}]+)\\}`, "g"));
  const merged = { ...defaults, ...declarations([...blocks].map(b => b[1]).join("\n")) };
  // A theme may point one token at another (`--accent-strong: var(--accent)`);
  // resolve one level so contrast checks read the real value.
  for (const [key, value] of Object.entries(merged)) {
    if (value.startsWith("var(")) merged[key] = merged[value.slice(4, -1).trim()];
  }
  return merged;
}
function color(value) {
  if (value.startsWith("#")) return [1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16)).concat(1);
  return value.match(/[\d.]+/g).map(Number);
}
function composite(fg, bg) {
  const alpha = fg[3] ?? 1;
  return fg.slice(0, 3).map((v, i) => v * alpha + bg[i] * (1 - alpha));
}
function luminance(rgb) {
  return rgb.slice(0, 3).reduce((total, v, i) => {
    const s = v / 255;
    return total + (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][i];
  }, 0);
}
function contrast(fg, bg) {
  const a = luminance(composite(fg, bg)), b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe("readable rail/tab information", () => {
  for (const theme of ["klide-light", "sage-garden", "sage-garden-dark", "cursor-dark", "vscode-dark", "github-light", "cerulean", "cerulean-dark", "solarized-dark"]) {
    it(`${theme}: secondary text passes on page/raised surfaces, body ink passes on selection`, () => {
      const t = tokens(theme), bg = color(t["--bg"]);
      for (const surface of ["--bg", "--bg-elevated"]) {
        expect(contrast(color(t["--fg-subtle"]), composite(color(t[surface]), bg)), `${theme} ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(color(t["--fg"]), composite(color(t["--bg-selected"]), bg))).toBeGreaterThanOrEqual(4.5);
    });
  }
});

describe("the faintest text", () => {
  for (const theme of ["cerulean", "cerulean-dark"]) {
    it(`${theme}: --fg-dim passes as text`, () => {
      const t = tokens(theme), bg = color(t["--bg"]);
      for (const surface of ["--bg", "--bg-elevated"]) {
        expect(contrast(color(t["--fg-dim"]), composite(color(t[surface]), bg)), `${theme} ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});

describe("text size", () => {
  it("never goes under 11px, over 10pt at the default zoom (Apple's minimum on the Mac)", () => {
    const src = new URL("../", import.meta.url);
    const small = readdirSync(src, { recursive: true })
      .filter(file => /\.(css|tsx)$/.test(file) && !/\.test\./.test(file))
      .flatMap(file => readFileSync(new URL(file, src), "utf8").split("\n")
        .filter(line => /font-?size: ?"?(?:\d|10)(?:\.\d+)?(?:px|"|,|;| )/i.test(line))
        .map(() => file));
    // Marks drawn as text inside a 14-18px circle, beside the words they mark.
    expect(small.sort()).toEqual([
      "components/ai/AgentActivity.tsx",
      "components/ai/askCard.css",
      "components/ai/ciFailureCard.css",
      "components/ai/ciFailureCard.css",
      "styles/tokens.css",
    ]);
  });

  it("sets no label in capitals (Design.md)", () => {
    const src = new URL("../", import.meta.url);
    const capitals = readdirSync(src, { recursive: true })
      .filter(file => /\.(css|tsx?)$/.test(file) && !/\.test\./.test(file))
      .filter(file => readFileSync(new URL(file, src), "utf8").split("\n")
        .some(line => /text-?transform:\s*"?(uppercase|capitalize)|font-?variant(-?caps)?:\s*"?[a-z-]*small-caps/i.test(line)));
    expect(capitals).toEqual([]);
  });
});

// One scale for corners and one set of lines (Design.md), so a theme can make
// them finer in one place.
describe("corners and outlines", () => {
  const files = readdirSync(new URL("../", import.meta.url), { recursive: true })
    .filter(file => /\.(css|tsx)$/.test(file) && !/\.test\./.test(file));
  const hits = pattern => files.flatMap(file => readFileSync(new URL(`../${file}`, import.meta.url), "utf8")
    .split("\n").filter(line => pattern.test(line)).map(line => `${file}: ${line.trim().slice(0, 80)}`));

  it("a corner of 9px or more comes from a --radius token", () => {
    expect(hits(/border[A-Za-z-]*radius["']?: ?[^;,}]*(?<![\w.-])(?:9|[1-9]\d)(?:px|\b(?!%|\d))/i)
      // The Git preview while closed, drawn at about half size.
      .filter(hit => !hit.endsWith("border-radius: 20px;"))).toEqual([]);
  });

  it("a plain outline comes from a --hairline token", () => {
    expect(hits(/(?<!-w: +)1px solid var\(--(?:border|panel-border|composer-border)\)/)
      .filter(hit => !/--hairline/.test(hit))).toEqual([]);
  });
});

describe("non-text and status contrast", () => {
  for (const theme of ["klide-light", "sage-garden", "sage-garden-dark", "cursor-dark", "vscode-dark", "github-light", "cerulean", "cerulean-dark", "solarized-dark"]) {
    it(`${theme}: accent (focus ring + icons) >=3:1, status colors and code comments >=4.5:1`, () => {
      const t = tokens(theme), bg = color(t["--bg"]);
      for (const surface of ["--bg", "--bg-elevated"]) {
        // The shared :focus-visible rule outlines with --focus-ring = var(--accent).
        expect(contrast(color(t["--accent"]), composite(color(t[surface]), bg)), `${theme} accent on ${surface}`).toBeGreaterThanOrEqual(3);
        // Status colors are also used as text, and --accent-strong is the
        // accent as text (review-mode note label) — same 4.5:1 bar.
        for (const token of ["--success", "--warning", "--danger", "--accent-strong"]) {
          expect(contrast(color(t[token]), composite(color(t[surface]), bg)), `${theme} ${token} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(contrast(color(t["--code-comment"]), color(t["--editor-bg"])), `${theme} code-comment on editor-bg`).toBeGreaterThanOrEqual(4.5);
    });
  }
});

it("gives the sidebar and the page the same colours with Workspace on or off", () => {
  const painted = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{};]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) => /\.klide-focus-(rail|main)(\[[^\]]*\])*\s*(,|\)|$)/.test(selector.trim()))
    .flatMap(([, selector, body]) => (body.match(/(?<![-\w])background: ([^;]+);/) ?? []).slice(1).map(value => `${selector.trim()} ${value}`));
  expect(painted.sort()).toEqual([".klide-focus-main var(--bg-elevated)", ".klide-focus-rail var(--bg)"]);
});

it("keeps the page pure and the chrome grey, in the dark as in the light", () => {
  for (const theme of ["klide-light", "sage-garden", "github-light", "cerulean", "sage-garden-dark", "cursor-dark", "vscode-dark", "cerulean-dark", "solarized-dark"]) {
    const t = tokens(theme);
    expect(t["--bg-elevated"], `${theme} page matches the code editor`).toBe(t["--editor-bg"]);
    const page = luminance(color(t["--bg-elevated"])), chrome = luminance(color(t["--bg"]));
    // Menus, dialogs and message boxes stand out from the page they cover.
    const float = luminance(color(t["--bg-float"]));
    if (theme.endsWith("-dark")) {
      expect(page, `${theme} page is darker than its chrome`).toBeLessThan(chrome);
      expect(float, `${theme} menus are lighter than the page`).toBeGreaterThanOrEqual(chrome);
      expect(contrast(color(t["--fg-subtle"]), color(t["--bg-float"])), `${theme} quiet text in a menu`).toBeGreaterThanOrEqual(4.5);
    }
    else expect(page, `${theme} page is lighter than its chrome`).toBeGreaterThan(chrome);
  }
});
