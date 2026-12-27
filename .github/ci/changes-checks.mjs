// Run: node --test .github/ci/changes-checks.mjs  (CI runs it too).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RUST_READS, rustNeeded } from "./changes.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("a frontend or docs change skips Rust", () => {
  assert.equal(rustNeeded(["src/components/AiPanel.tsx", "src/styles/tokens.css"]), false);
  assert.equal(rustNeeded(["CHANGELOG.md", "docs/ARCHITECTURE.md"]), false);
});

test("anything Rust is built from, or an unknown path, runs it", () => {
  for (const file of [
    "src-tauri/src/lib.rs",
    "src-tauri/resources/klide-skill/SKILL.md",
    "schemas/klide-coordination-event.schema.json",
    "scripts/remote-host/install-host.sh",
    "public/klide-logo-light.svg",
    "package.json",
    ".github/workflows/ci.yml",
    ".github/ci/changes.mjs",
    "something-new/file.txt",
    ...RUST_READS,
  ]) {
    assert.equal(rustNeeded([file]), true, file);
    assert.equal(rustNeeded(["src/App.tsx", file]), true, `App.tsx + ${file}`);
  }
  assert.equal(rustNeeded([]), true);
});

test("every path outside src-tauri that Rust names runs it", () => {
  const sources = readdirSync(join(root, "src-tauri"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".rs"))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .filter((file) => !file.startsWith("src-tauri/target/"));
  assert.ok(sources.length > 100, `only found ${sources.length} Rust files`);
  let named = 0;
  for (const file of sources) {
    for (const [, path] of readFileSync(join(root, file), "utf8").matchAll(/"((?:\.\.\/)+[A-Za-z.][^"\n]*)"/g)) {
      // include_str! starts from the file's folder, CARGO_MANIFEST_DIR from src-tauri.
      const targets = [posix.join(posix.dirname(file), path), posix.join("src-tauri", path)]
        .filter((target) => !target.startsWith("..") && !target.startsWith("src-tauri/"));
      for (const target of targets) {
        // lib.rs walks the whole of src/ for `@tauri-apps/plugin-*` imports; a
        // new plugin comes with a package.json change, which runs Rust.
        if (target === "src") continue;
        let known;
        try {
          readFileSync(join(root, target));
          known = true;
        } catch (error) {
          known = error.code === "EISDIR";
        }
        if (!known) continue;
        named += 1;
        assert.ok(rustNeeded([target]), `${file} reads ${target}: add it to RUST_READS in .github/ci/changes.mjs`);
      }
    }
  }
  assert.ok(named > 20, `only found ${named} outside paths`);
});
