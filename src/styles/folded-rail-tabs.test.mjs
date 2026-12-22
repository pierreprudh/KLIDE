// Folded, the sidebar leaves the window's corner to the traffic lights and the
// buttons beside them; tokens.css moves the tabs out of the way. That rule
// reaches across several components by class name, so a rename in any of them
// would silently slide the tabs back underneath.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("tabs beside a folded sidebar", () => {
  // The Workspace strip already sits inside the canvas's 8px gutter; the
  // anchored IDE is flush with the window.
  it.each([
    [".klide-ws-strip", 8],
    ['.klide-anchored-side[data-open="false"] ~ * .klide-etabs-strip', 0],
  ])("%s is moved clear of the traffic lights", (strip, gutter) => {
    const css = read("./tokens.css");
    const start = css.indexOf(`.klide-focus-rail[data-collapsed] ~ .klide-shell-col ${strip} {`);
    expect(start).toBeGreaterThan(-1);
    const margin = css.slice(start, css.indexOf("}", start)).match(/margin-left: (\d+)px;/)?.[1];
    // 98px of traffic lights, then three 28px buttons and their gaps.
    expect(Number(margin) + gutter).toBeGreaterThanOrEqual(98 + 3 * 28 + 2 * 2);
  });

  it("size themselves over the time the sidebar takes", () => {
    const css = read("./tokens.css").match(/--rail-fold: (\d+)ms;/)?.[1];
    const js = read("../components/workspace/WorkspaceStrip.tsx").match(/const FOLD_MS = (\d+);/)?.[1];
    expect(js).toBe(css);
  });

  it.each([
    ["../App.tsx", 'className="klide-shell-col"'],
    ["../components/WorkspaceRail.tsx", 'className="klide-focus-rail"'],
    ["../components/workspace/WorkspaceStrip.tsx", 'className="klide-ws-strip"'],
    ["../components/TabBar.tsx", "klide-etabs-strip"],
    ["../components/AnchoredWorkbench.tsx", "--anchored-side-top"],
  ])("%s still renders %s", (file, name) => {
    expect(read(file)).toContain(name);
  });
});
