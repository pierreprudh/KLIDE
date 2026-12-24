import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// In Tauri `window.confirm(…)` answers with a promise, which reads as a yes:
// every question must go through `confirmAction.ts`.
function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

/** Code only: comments may talk about `window.confirm`. */
const code = (path) =>
  readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("browser prompts", () => {
  it("are never used: they do not wait for an answer", () => {
    const offenders = sources("src")
      .filter((path) => path !== join("src", "confirmAction.ts"))
      .filter((path) => /(?<![\w.])(?:window\.|globalThis\.)?(?:confirm|alert|prompt)\(/.test(code(path)));
    expect(offenders).toEqual([]);
  });
});
