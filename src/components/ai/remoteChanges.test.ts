import { describe, expect, it } from "vitest";
import { parseRemotePatch } from "./remoteChanges";

const PATCH = `diff --git a/README.md b/README.md
index 1111111..2222222 100644
--- a/README.md
+++ b/README.md
@@ -1,2 +1,3 @@
+<!-- Klide README -->
 # Klide
 text
diff --git a/notes.txt b/notes.txt
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/notes.txt
@@ -0,0 +1 @@
+Scratch notes for Klide.
\\ No newline at end of file

[New file big.bin omitted: larger than 256 KB.]
`;

describe("parseRemotePatch", () => {
  it("draws tracked edits and new files with their own counts and status", () => {
    const { blocks, counts, notes } = parseRemotePatch(PATCH);
    expect(blocks.filter((b) => b.kind === "file").map((b) => b.kind === "file" && b.path)).toEqual(["README.md", "notes.txt"]);
    expect(counts.get("README.md")).toEqual({ status: "M", additions: 1, deletions: 0 });
    expect(counts.get("notes.txt")).toEqual({ status: "A", additions: 1, deletions: 0 });
    expect(notes).toEqual(["New file big.bin omitted: larger than 256 KB."]);
    expect(blocks.some((b) => b.kind === "line" && b.code.includes("No newline"))).toBe(false);
  });

  it("is empty for no changes", () => {
    expect(parseRemotePatch("").blocks).toEqual([]);
  });
});
