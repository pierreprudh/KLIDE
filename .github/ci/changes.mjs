// Which CI jobs can this change affect? Used by ci.yml's `changes` job.
//
// The Rust jobs take 10 to 20 minutes; a change to the frontend or the docs
// can't break them. This only ever says "skip" when every changed file is
// known to be out of Rust's reach. An unknown path, an empty list or a git
// error runs everything, and a push to main always does.
//
// changes-checks.mjs checks the list below against the paths the Rust sources
// really name, so a new `include_str!("../../src/…")` can't slip past it.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Frontend files the crate embeds or its tests read. */
export const RUST_READS = [
  "src/agent/ci_watch_prompt.fixture.txt",
  "src/agent/coordination.ts",
  "src/agent/durableMissions.ts",
  "src/agent/fixtures/missionReadiness.json",
  "src/agent/nativePermissionModes.json",
  "src/agent/past.cases.json",
  "src/agent/providerCatalog.generated.ts",
  "src/agent/providers.ts",
  "src/agent/subagents.ts",
  "src/agent/types.ts",
  "src/components/ai/contextWindow.ts",
  "src/delegates.ts",
  "src/ipc/git.ts",
  "src/machineReadiness.cases.json",
  "src/runs.ts",
  "preview/design-feedback/catalog.json",
];

/** Folders and files Rust never looks at, apart from RUST_READS. */
const OUT_OF_REACH = [
  /^src\//,
  /^docs\//,
  /^preview\//,
  /^[^/]+\.md$/,
  /^\.github\/(assets|recap|review)\//,
  /^\.github\/workflows\/(?!ci\.yml$)/,
];

export function rustNeeded(files) {
  if (files.length === 0) return true;
  return files.some((file) => RUST_READS.includes(file) || !OUT_OF_REACH.some((path) => path.test(file)));
}

/** What the PR changes: its merge commit against the base it merges into. */
function changedFiles() {
  return execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD"], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let rust = true;
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    try {
      const files = changedFiles();
      rust = rustNeeded(files);
      console.log(`${files.length} changed files; Rust jobs ${rust ? "run" : "are skipped"}`);
    } catch (error) {
      console.log(`::warning::could not list the changed files, running everything: ${error.message}`);
    }
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `rust=${rust}\n`);
}
