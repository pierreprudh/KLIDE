import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { GAP, spaced } from "./gap";

it("shows a name saved with the old separator with space instead", () => {
  expect(spaced("Work · 1a2b3c")).toBe(`Work${GAP}1a2b3c`);
});

// Design.md: no middle dots. These read or store one, and never show it.
const STORED = new Set([
  "gap.ts", // what `spaced` replaces
  "nightScans.ts", // how a saved scan is recognised
  "agent/botActivity.ts", // a heading in klide-bot's GitHub reviews
  "components/SpaceAgents.tsx", // the name a saved login already has
  "components/ProjectMarkPicker.tsx", // the seed of a project's colours
  "components/diffView.tsx", // three dots for the lines left out
  "components/design/DesignMode.tsx", // being reworked
]);

it("writes no middle dot in the interface", () => {
  const src = new URL("./", import.meta.url);
  const comments = /\/\*[\s\S]*?\*\/|(?<![:"'`])\/\/[^\n]*/g;
  const found = readdirSync(src, { recursive: true })
    .filter(file => /\.(tsx?|css)$/.test(file) && !/\.test\./.test(file) && !STORED.has(file))
    .flatMap(file => readFileSync(new URL(file, src), "utf8").replace(comments, "").split("\n")
      .filter(line => line.includes("·")).map(line => `${file}: ${line.trim().slice(0, 100)}`));
  expect(found).toEqual([]);
});
