import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Klide keeps the arrow cursor everywhere, like a native Mac app (CLAUDE.md,
// design rules). The hand slips back in one `cursor: "pointer"` at a time.
function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("cursor", () => {
  it("is never the hand", () => {
    const offenders = sources("src").filter((path) =>
      /cursor:\s*["']?pointer|["']pointer["']/.test(readFileSync(path, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
