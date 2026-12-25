import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./confirmAction", () => ({ confirmAction: vi.fn() }));

import { changedOnDisk, createOpenFiles, filePath } from "./openFiles";

const ROOT = "/code/app";
const A = "/code/app/src/a.ts";

/** A disk made of a Map, one clock tick per write. */
function disk(files: Record<string, string>) {
  const held = new Map(Object.entries(files).map(([path, text]) => [path, { text, mtimeMs: 1 }]));
  let clock = 1;
  const api = {
    readText: vi.fn(async (_root: string, path: string) => {
      const file = held.get(path);
      if (!file) throw new Error("No such file");
      return file.text;
    }),
    readTexts: vi.fn(async (_root: string, paths: string[]) =>
      Object.fromEntries(paths.flatMap((path) => (held.has(path) ? [[path, held.get(path)!.text]] : [])))),
    readImage: vi.fn(async (_root: string, path: string) => `data:image/png;base64,${path}`),
    metrics: vi.fn(async (_root: string, paths: string[]) =>
      Object.fromEntries(paths.map((path) => {
        const file = held.get(path);
        return [path, { exists: Boolean(file), mtimeMs: file?.mtimeMs ?? 0, size: file?.text.length ?? 0 }];
      }))),
    // As Rust does it: only over what the writer last saw.
    write: vi.fn(async (_root: string, path: string, text: string, lastSeen: string | null | undefined) => {
      const now = held.get(path)?.text ?? null;
      if (lastSeen !== undefined && now !== lastSeen && now !== text) throw `${path} changed on disk since it was read, so nothing was written.`;
      put(path, text);
    }),
  };
  const put = (path: string, text: string) => void held.set(path, { text, mtimeMs: ++clock });
  return { api, put, drop: (path: string) => void held.delete(path), text: (path: string) => held.get(path)?.text };
}

const confirm = vi.fn();
const notify = vi.fn();
function editor(files: Record<string, string> = { [A]: "one" }) {
  const on = disk(files);
  const open = createOpenFiles({ ...on.api, confirm, notify });
  const file = (path = A) => open.get().files.find((entry) => entry.path === path);
  return { ...open, disk: on, file };
}

beforeEach(() => { confirm.mockReset().mockResolvedValue(true); notify.mockReset(); });

describe("one file, one tab", () => {
  it.each(["src/a.ts", "./src/a.ts", "src/lib/../a.ts", "/code/app/src/a.ts", "/code/app//src/a.ts"])(
    "%s is the same file as the Explorer's",
    async (spelling) => {
      const editing = editor();
      await editing.open(ROOT, A);
      await editing.open(ROOT, spelling);
      expect(editing.get().files.map((file) => file.path)).toEqual([A]);
      expect(filePath(`${ROOT}/`, spelling)).toBe(A);
    },
  );

  it("two clicks before the first read comes back still open one tab", async () => {
    const editing = editor();
    await Promise.all([editing.open(ROOT, "src/a.ts"), editing.open(ROOT, A)]);
    expect(editing.get()).toMatchObject({ files: [{ path: A }], activeIdx: 0 });
  });

  it("going back to an open file keeps what was typed", async () => {
    const editing = editor({ [A]: "one", "/code/app/b.ts": "b" });
    await editing.open(ROOT, A);
    editing.edit(A, "mine");
    await editing.open(ROOT, "b.ts");
    await editing.open(ROOT, "src/a.ts");
    expect(editing.get().activeIdx).toBe(0);
    expect(editing.file()).toMatchObject({ code: "mine", dirty: true });
  });

  it("an image opens as a picture from any door, and is never written", async () => {
    const editing = editor();
    await editing.open(ROOT, "logo.png");
    expect(editing.file("/code/app/logo.png")?.dataUri).toContain("data:image/png");
    await editing.save("/code/app/logo.png", { ask: true });
    expect(editing.disk.api.write).not.toHaveBeenCalled();
  });

  it("a file that cannot be read opens nothing and says why", async () => {
    const editing = editor();
    await expect(editing.open(ROOT, "gone.ts")).rejects.toThrow("No such file");
    expect(editing.get()).toEqual({ files: [], activeIdx: -1 });
  });
});

describe("a file belongs to the project it was opened from", () => {
  it("is saved and watched there, not in the project open now", async () => {
    const editing = editor({ [A]: "one", "/code/other/src/a.ts": "theirs" });
    await editing.open(ROOT, "src/a.ts");
    await editing.open("/code/other", "src/a.ts");
    expect(editing.get().files).toHaveLength(2);
    editing.edit(A, "mine");
    await editing.save(A, { ask: true });
    expect(editing.disk.text(A)).toBe("mine");
    expect(editing.disk.text("/code/other/src/a.ts")).toBe("theirs");
    editing.disk.put("/code/other/src/a.ts", "newer");
    await editing.check();
    expect(editing.file("/code/other/src/a.ts")?.code).toBe("newer");
    expect(editing.file()?.code).toBe("mine");
  });

  it("an agent's edit in a worktree does not reach the main checkout's tab", async () => {
    const editing = editor({ [A]: "one", "/code/app-worktrees/x/src/a.ts": "branch" });
    await editing.open(ROOT, A);
    await editing.wroteTo("/code/app-worktrees/x", "src/a.ts");
    expect(editing.file()).toMatchObject({ code: "one", dirty: false });
    expect(editing.disk.api.metrics).not.toHaveBeenCalled();
  });
});

describe("what you typed is never replaced", () => {
  it("text typed while a save is under way stays, unsaved, without a false alarm", async () => {
    const editing = editor();
    await editing.open(ROOT, A);
    editing.edit(A, "one two");
    const saving = editing.save(A, { ask: true });
    await Promise.resolve();
    editing.edit(A, "one two three");
    await saving;
    expect(editing.disk.text(A)).toBe("one two");
    expect(editing.file()).toMatchObject({ code: "one two three", dirty: true, diskCode: "one two" });
    await editing.check();
    expect(changedOnDisk(editing.file()!)).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it("an agent writing the file you are editing flags it and keeps your text", async () => {
    const editing = editor();
    await editing.open(ROOT, A);
    editing.edit(A, "mine");
    editing.disk.put(A, "agent");
    await editing.wroteTo(ROOT, "src/a.ts");
    expect(editing.file()).toMatchObject({ code: "mine", dirty: true, externalChanged: true });
    expect(notify).toHaveBeenCalledWith("a.ts changed on disk");
  });

  it("a flagged file is not auto-saved, and ⌘S asks first", async () => {
    const editing = editor();
    await editing.open(ROOT, A);
    editing.edit(A, "mine");
    editing.disk.put(A, "theirs");
    await editing.check();
    await editing.save(A, { ask: false });
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockResolvedValueOnce(false);
    await editing.save(A, { ask: true });
    expect(editing.disk.text(A)).toBe("theirs");
    await editing.save(A, { ask: true });
    expect(editing.disk.text(A)).toBe("mine");
    expect(editing.file()).toMatchObject({ dirty: false, externalChanged: false });
  });

  it("a change the watcher has not seen yet stops a save too", async () => {
    const editing = editor();
    await editing.open(ROOT, A);
    editing.edit(A, "mine");
    editing.disk.put(A, "theirs");
    await editing.save(A, { ask: false });
    expect(editing.disk.text(A)).toBe("theirs");
    expect(editing.file()).toMatchObject({ code: "mine", dirty: true, externalChanged: true });

    editing.disk.put(A, "theirs again");
    confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await editing.save(A, { ask: true });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(editing.disk.text(A)).toBe("theirs again");
    await editing.save(A, { ask: true });
    expect(editing.disk.text(A)).toBe("mine");
  });

  it("⌘S on a tab without edits never puts older text back", async () => {
    const editing = editor();
    await editing.open(ROOT, A);
    editing.disk.put(A, "theirs");
    await editing.save(A, { ask: true });
    expect(editing.disk.text(A)).toBe("theirs");
    expect(editing.file()).toMatchObject({ code: "theirs", dirty: false });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("saving a file that went away asks, then creates it", async () => {
    const editing = editor();
    await editing.open(ROOT, A);
    editing.disk.drop(A);
    await editing.check();
    await editing.save(A, { ask: true });
    expect(confirm).toHaveBeenCalledWith("Saving creates it again.", { title: "a.ts is no longer on disk", action: "Save" });
    expect(editing.disk.text(A)).toBe("one");
  });

  it("stays flagged when the file is only touched afterwards", async () => {
    const editing = editor();
    await editing.open(ROOT, A);
    editing.edit(A, "mine");
    editing.disk.put(A, "theirs");
    await editing.check();
    editing.disk.put(A, "theirs");
    await editing.check();
    expect(editing.file()?.externalChanged).toBe(true);
  });

  it("closing asks once there are edits, and a no keeps the tab", async () => {
    const editing = editor();
    await editing.open(ROOT, A);
    editing.edit(A, "mine");
    confirm.mockResolvedValueOnce(false);
    await editing.close(A, { ask: true });
    expect(editing.file()?.code).toBe("mine");
    await editing.close(A, { ask: true });
    expect(editing.get()).toEqual({ files: [], activeIdx: -1 });
  });

  it("a failed save says so and stays unsaved", async () => {
    const editing = editor();
    await editing.open(ROOT, A);
    editing.edit(A, "mine");
    editing.disk.api.write.mockRejectedValueOnce(new Error("disk full"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await editing.save(A, { ask: true });
    log.mockRestore();
    expect(notify).toHaveBeenCalledWith("Save failed: disk full");
    expect(editing.file()).toMatchObject({ code: "mine", dirty: true });
  });
});

describe("a tab without edits follows the disk", () => {
  it("reloads, and says so only when no agent of ours wrote it", async () => {
    const editing = editor();
    await editing.open(ROOT, A);
    editing.disk.put(A, "agent");
    await editing.wroteTo(ROOT, "src/a.ts");
    expect(editing.file()).toMatchObject({ code: "agent", dirty: false });
    expect(notify).not.toHaveBeenCalled();
    editing.disk.put(A, "someone");
    await editing.check();
    expect(editing.file()?.code).toBe("someone");
    expect(notify).toHaveBeenCalledWith("Reloaded a.ts");
  });

  it("reads nothing while no file moved", async () => {
    const editing = editor();
    await editing.open(ROOT, A);
    await editing.check();
    editing.disk.api.readTexts.mockClear();
    await editing.check();
    expect(editing.disk.api.readTexts).not.toHaveBeenCalled();
  });

  it("an old look at the disk does not undo a save made meanwhile", async () => {
    const editing = editor();
    await editing.open(ROOT, A);
    let answer = (_: Record<string, string>) => {};
    editing.disk.api.readTexts.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const looking = editing.check();
    await vi.waitFor(() => expect(editing.disk.api.readTexts).toHaveBeenCalled());
    editing.edit(A, "mine");
    await editing.save(A, { ask: true });
    answer({ [A]: "one" });
    await looking;
    expect(editing.file()).toMatchObject({ code: "mine", dirty: false });
  });

  it("a file that goes away is said once, and settles when it returns", async () => {
    const editing = editor();
    await editing.open(ROOT, A);
    editing.disk.drop(A);
    await editing.check();
    await editing.check();
    expect(notify.mock.calls).toEqual([["a.ts is unavailable on disk"]]);
    expect(changedOnDisk(editing.file()!)).toBe(true);
    editing.disk.put(A, "one");
    await editing.check();
    expect(changedOnDisk(editing.file()!)).toBe(false);
  });
});

it("renaming or deleting a folder carries the files under it, and only those", async () => {
  const editing = editor({ [A]: "a", "/code/app/src-old/b.ts": "b", "/code/app/c.ts": "c" });
  for (const path of [A, "src-old/b.ts", "c.ts"]) await editing.open(ROOT, path);
  editing.renamed("/code/app/src", "/code/app/lib");
  expect(editing.get().files.map((file) => file.path)).toEqual(["/code/app/lib/a.ts", "/code/app/src-old/b.ts", "/code/app/c.ts"]);
  editing.deleted("/code/app/lib");
  expect(editing.get()).toMatchObject({ files: [{ path: "/code/app/src-old/b.ts" }, { path: "/code/app/c.ts" }], activeIdx: 1 });
});
