import { listWorkspaceDir, type WorkspaceEntry } from "../../workspaceFs";

const WALK_IGNORE = new Set([
  "node_modules", ".git", "target", "dist", "build", ".next", ".turbo",
  ".cache", "out", "coverage", ".venv", "__pycache__", ".idea",
]);

/** How many `list_dir` calls one walk keeps in flight. Each lands on the
 *  shared blocking pool every other command uses, so this is a hard bound for
 *  the whole walk, not per directory. */
const WALK_CONCURRENCY = 8;

/** Every file under `root` (relative paths, sorted), up to 4000, at most nine
 *  levels deep. Walks one level at a time: a level's directories are listed
 *  `WALK_CONCURRENCY` at once, then read back in listing order, so the same
 *  tree always yields the same files — including which ones survive the cap,
 *  where shallower files win over deeper ones. */
export async function listWorkspaceFiles(root: string): Promise<string[]> {
  const MAX = 4000;
  const MAX_DEPTH = 8;
  const out: string[] = [];
  let level: string[] = [""];
  for (let depth = 0; depth <= MAX_DEPTH && level.length > 0 && out.length < MAX; depth++) {
    const listed = await listAll(root, level);
    const next: string[] = [];
    for (let i = 0; i < level.length && out.length < MAX; i++) {
      const rel = level[i];
      for (const e of listed[i]) {
        if (out.length >= MAX) break;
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
  return out.sort();
}

/** List each directory with at most `WALK_CONCURRENCY` calls in flight; the
 *  answers come back in the order asked. An unreadable directory reads empty. */
async function listAll(root: string, dirs: string[]): Promise<WorkspaceEntry[][]> {
  const results: WorkspaceEntry[][] = new Array(dirs.length);
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < dirs.length) {
      const i = nextIdx++;
      const rel = dirs[i];
      try {
        results[i] = await listWorkspaceDir(root, rel || root);
      } catch {
        results[i] = [];
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(WALK_CONCURRENCY, dirs.length) }, worker));
  return results;
}
