// Folded, the sidebar leaves the window's corner to the traffic lights and the
// buttons beside them; tokens.css moves the tabs out of the way. That rule
// reaches across several components by class name, so a rename in any of them
// would silently slide the tabs back underneath.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("tabs beside a folded sidebar", () => {
  it("are moved clear of the traffic lights", () => {
    const rule = read("./tokens.css").match(
      /\.klide-focus-rail\[data-collapsed\] ~ \.klide-shell-col \.klide-ws-strip,[^{]*\.klide-etabs-strip \{\s*margin-left: calc\(98px \/ var\(--window-zoom\) \+ (\d+)px\);/,
    );
    // 98px of traffic lights, then three 28px buttons and their gaps, less the
    // 8px gutter the tabs already sit inside.
    expect(Number(rule?.[1]) + 8).toBeGreaterThanOrEqual(3 * 28 + 2 * 2);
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
