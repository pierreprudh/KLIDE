#!/usr/bin/env node
/**
 * Benchmark: chatty per-directory IPC vs single batched Rust walk.
 *
 * Measures the performance characteristic that `list_workspace_files` (Rust)
 * optimized: walking a project tree with one IPC call instead of one per
 * directory. Run from the repo root:
 *
 *   node scripts/bench-directory-walk.mjs
 *
 * The script builds a synthetic 350-directory project tree, then measures:
 *   - Current (before): N IPC calls, each with canonicalize(root) +
 *     canonicalize(path) + readdir — simulating the old TypeScript walk.
 *   - Proposed (after): 1 IPC call, single canonicalize + recursive readdir —
 *     matching the new Rust `list_workspace_files` command.
 *
 * IPC overhead is simulated at 0.5ms per call (conservative; real Tauri IPC
 * is typically 0.5–2ms depending on payload size).
 */

import { readdir, realpath, mkdir, writeFile, rm } from "fs/promises";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const WALK_IGNORE = new Set([
  "node_modules", ".git", "target", "dist", "build", ".next", ".turbo",
  ".cache", "out", "coverage", ".venv", "__pycache__", ".idea",
]);
const MAX_FILES = 4000;
const MAX_DEPTH = 8;
const IPC_OVERHEAD_US = 500;

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEST_ROOT = join(__dirname, "..", ".bench-testroot");

function sleep(us) {
  const end = performance.now() + us / 1000;
  while (performance.now() < end) {}
}

async function buildTestTree() {
  await rm(TEST_ROOT, { recursive: true, force: true });
  await mkdir(TEST_ROOT, { recursive: true });
  for (let i = 1; i <= 50; i++) {
    const pkg = join(TEST_ROOT, `packages/pkg${i}`);
    for (const sub of ["src", "src/components", "src/hooks", "src/utils", "src/__tests__", "src/styles"]) {
      await mkdir(join(pkg, sub), { recursive: true });
    }
    for (let j = 1; j <= 8; j++) {
      await writeFile(join(pkg, `src/file${j}.ts`), "");
      await writeFile(join(pkg, `src/components/Comp${j}.tsx`), "");
      await writeFile(join(pkg, `src/hooks/use${j}.ts`), "");
      await writeFile(join(pkg, `src/utils/util${j}.ts`), "");
      await writeFile(join(pkg, `src/__tests__/test${j}.test.ts`), "");
    }
    await writeFile(join(pkg, "package.json"), "{}");
  }
  for (const dir of ["node_modules/pkg/lib", ".git/objects", "dist/assets", "target/debug", ".next", "coverage"]) {
    await mkdir(join(TEST_ROOT, dir), { recursive: true });
    await writeFile(join(TEST_ROOT, dir, "file.js"), "");
  }
  for (const f of ["package.json", "tsconfig.json", "README.md", "vite.config.ts"]) {
    await writeFile(join(TEST_ROOT, f), "");
  }
}

// ─── Before: chatty per-directory IPC ───
async function simulateListDirIPC(workspaceRoot, dirPath) {
  sleep(IPC_OVERHEAD_US);
  const root = await realpath(workspaceRoot);
  const real = await realpath(dirPath);
  if (!real.startsWith(root)) throw new Error("outside workspace");
  const entries = await readdir(real, { withFileTypes: true });
  return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
}

async function currentApproach(workspaceRoot) {
  let ipcCalls = 0;
  const out = [];
  let level = [""];
  for (let depth = 0; depth <= MAX_DEPTH && level.length > 0 && out.length < MAX_FILES; depth++) {
    const next = [];
    for (const rel of level) {
      if (out.length >= MAX_FILES) break;
      const dirPath = rel ? join(workspaceRoot, rel) : workspaceRoot;
      ipcCalls++;
      let entries;
      try { entries = await simulateListDirIPC(workspaceRoot, dirPath); } catch { entries = []; }
      for (const e of entries) {
        if (out.length >= MAX_FILES) break;
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory) {
          if (!WALK_IGNORE.has(e.name)) next.push(childRel);
        } else {
          out.push(childRel);
        }
      }
    }
    level = next;
  }
  return { files: out.sort(), ipcCalls };
}

// ─── After: single batched walk (matches Rust list_workspace_files) ───
async function batchedWalk(root, rel, depth, out) {
  if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;
  const dirPath = rel ? join(root, rel) : root;
  let entries;
  try { entries = await readdir(dirPath, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= MAX_FILES) break;
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!WALK_IGNORE.has(e.name)) await batchedWalk(root, childRel, depth + 1, out);
    } else {
      out.push(childRel);
    }
  }
}

async function proposedApproach(workspaceRoot) {
  sleep(IPC_OVERHEAD_US);
  const root = await realpath(workspaceRoot);
  const out = [];
  await batchedWalk(root, "", 0, out);
  return { files: out.sort(), ipcCalls: 1 };
}

async function bench(fn, iterations = 20) {
  await fn();
  const times = [];
  let result;
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    result = await fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return {
    avg: times.reduce((a, b) => a + b, 0) / times.length,
    median: times[Math.floor(times.length / 2)],
    min: times[0],
    max: times[times.length - 1],
    result,
  };
}

async function main() {
  console.log("=== Klide Directory Walk Benchmark ===\n");
  console.log("Building test tree (350 directories, ~2000 files)...");
  await buildTestTree();

  let dirCount = 0;
  async function countDirs(dir) {
    dirCount++;
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        if (e.isDirectory() && !WALK_IGNORE.has(e.name)) await countDirs(join(dir, e.name));
      }
    } catch {}
  }
  await countDirs(TEST_ROOT);
  console.log(`Walkable directories: ${dirCount}`);
  console.log(`IPC overhead simulated: ${IPC_OVERHEAD_US}µs/call\n`);

  console.log("Running 20 iterations each...\n");
  const current = await bench(() => currentApproach(TEST_ROOT));
  const proposed = await bench(() => proposedApproach(TEST_ROOT));

  console.log("┌─────────────────┬──────────────────┬──────────────────┐");
  console.log("│ Metric          │ Before (chatty)  │ After (batched)  │");
  console.log("├─────────────────┼──────────────────┼──────────────────┤");
  console.log(`│ IPC calls       │ ${String(current.result.ipcCalls).padStart(16)} │ ${String(proposed.result.ipcCalls).padStart(16)} │`);
  console.log(`│ Files found     │ ${String(current.result.files.length).padStart(16)} │ ${String(proposed.result.files.length).padStart(16)} │`);
  console.log(`│ Avg time        │ ${current.avg.toFixed(2).padStart(14)}ms │ ${proposed.avg.toFixed(2).padStart(14)}ms │`);
  console.log(`│ Median time     │ ${current.median.toFixed(2).padStart(14)}ms │ ${proposed.median.toFixed(2).padStart(14)}ms │`);
  console.log(`│ Min time        │ ${current.min.toFixed(2).padStart(14)}ms │ ${proposed.min.toFixed(2).padStart(14)}ms │`);
  console.log(`│ Max time        │ ${current.max.toFixed(2).padStart(14)}ms │ ${proposed.max.toFixed(2).padStart(14)}ms │`);
  console.log("└─────────────────┴──────────────────┴──────────────────┘");
  console.log();

  const sameFiles = JSON.stringify(current.result.files) === JSON.stringify(proposed.result.files);
  console.log(`Identical results: ${sameFiles ? "✅ yes" : "❌ NO — regression!"}`);
  console.log(`Speedup (avg):     ${(current.avg / proposed.avg).toFixed(1)}x`);
  console.log(`Speedup (median):  ${(current.median / proposed.median).toFixed(1)}x`);
  console.log(`IPC reduction:     ${current.result.ipcCalls} → ${proposed.result.ipcCalls} (${current.result.ipcCalls}x fewer calls)`);

  await rm(TEST_ROOT, { recursive: true, force: true });
}

main().catch(console.error);
