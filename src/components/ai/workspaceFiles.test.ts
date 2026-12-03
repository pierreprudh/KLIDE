import { beforeEach, describe, expect, it, vi } from "vitest";

const { listMock } = vi.hoisted(() => ({ listMock: vi.fn() }));
vi.mock("../../workspaceFs", () => ({ listWorkspaceDir: listMock }));

import { listWorkspaceFiles } from "./workspaceFiles";

type Tree = { [name: string]: Tree | null };

/** A fake `list_dir` over `tree` that records how many calls overlap. Each
 *  answer settles after a random delay so sibling calls finish out of order. */
function fakeFs(tree: Tree) {
  let active = 0;
  let peak = 0;
  listMock.mockImplementation(async (root: string, path: string) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, Math.random() * 3));
    active--;
    const rel = path === root ? "" : path;
    let node: Tree | null = tree;
    for (const part of rel ? rel.split("/") : []) node = node?.[part] ?? null;
    if (!node) throw new Error("not a directory");
    return Object.entries(node).map(([name, child]) => ({ name, isDirectory: child !== null }));
  });
  return { peak: () => peak };
}

/** `width` directories per level, `depth` levels, one file in each. */
function wideTree(width: number, depth: number): Tree {
  const node: Tree = { "f.ts": null };
  if (depth > 0) for (let i = 0; i < width; i++) node[`d${i}`] = wideTree(width, depth - 1);
  return node;
}

beforeEach(() => listMock.mockReset());

describe("listWorkspaceFiles", () => {
  it("lists every file, skips ignored folders, and sorts", async () => {
    fakeFs({
      "b.ts": null,
      src: { "a.ts": null, lib: { "c.ts": null } },
      node_modules: { "x.js": null },
      ".git": { HEAD: null },
    });
    expect(await listWorkspaceFiles("/ws")).toEqual(["b.ts", "src/a.ts", "src/lib/c.ts"]);
  });

  it("never has more than eight list_dir calls in flight across the whole walk", async () => {
    const fs = fakeFs(wideTree(6, 3));
    const files = await listWorkspaceFiles("/ws");
    expect(files).toHaveLength(1 + 6 + 36 + 216);
    expect(fs.peak()).toBeLessThanOrEqual(8);
  });

  it("keeps the same files under the cap however the calls settle", async () => {
    // 9^4 = 6561 leaf files plus the inner ones: well past the 4000 cap.
    fakeFs(wideTree(9, 4));
    const first = await listWorkspaceFiles("/ws");
    const second = await listWorkspaceFiles("/ws");
    expect(first).toHaveLength(4000);
    expect(second).toEqual(first);
  });

  it("reads an unreadable folder as empty", async () => {
    fakeFs({});
    listMock.mockImplementationOnce(async () => [
      { name: "a.ts", isDirectory: false },
      { name: "gone", isDirectory: true },
    ]);
    expect(await listWorkspaceFiles("/ws")).toEqual(["a.ts"]);
  });
});
