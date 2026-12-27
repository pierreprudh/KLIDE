import { describe, expect, it } from "vitest";
import {
  UNNAMED_GIT_STATUS,
  gitStatusLetter,
  gitStatusMark,
  gitStatusMarkForLetter,
  gitTreeMarks,
} from "./gitStatusMark";

describe("gitStatusLetter", () => {
  it("names the five statuses Klide shows", () => {
    expect(gitStatusLetter("??")).toBe("U");
    expect(gitStatusLetter(" M")).toBe("M");
    expect(gitStatusLetter("MM")).toBe("M");
    expect(gitStatusLetter("A ")).toBe("A");
    expect(gitStatusLetter(" D")).toBe("D");
    expect(gitStatusLetter("R ")).toBe("R");
  });

  it("returns null rather than inventing a letter", () => {
    expect(gitStatusLetter("")).toBeNull();
    expect(gitStatusLetter("  ")).toBeNull();
    expect(gitStatusLetter("!!")).toBeNull();
  });

  it("prefers Modified when a file is both staged and modified", () => {
    // "AM" = added then modified. The working-tree state is what a reader acts
    // on next, and M is the one both surfaces showed before this module.
    expect(gitStatusLetter("AM")).toBe("M");
  });
});

describe("gitStatusMark", () => {
  it("paints a new file the same colour whether or not it is tracked", () => {
    // The drift this module closes: Untracked was --success in the Explorer
    // and --accent in Git Review.
    expect(gitStatusMark("??")?.color).toBe("var(--success)");
    expect(gitStatusMark("A ")?.color).toBe("var(--success)");
  });

  it("carries a word behind every letter", () => {
    expect(gitStatusMark(" M")).toEqual({
      label: "M",
      color: "var(--warning)",
      title: "Modified",
    });
    expect(gitStatusMark(" D")?.title).toBe("Deleted");
    expect(gitStatusMark("R ")?.title).toBe("Renamed");
  });

  it("only ever names a theme token", () => {
    for (const status of ["??", "A ", " M", " D", "R "]) {
      expect(gitStatusMark(status)?.color).toMatch(/^var\(--[a-z-]+\)$/);
    }
    expect(UNNAMED_GIT_STATUS.color).toMatch(/^var\(--[a-z-]+\)$/);
  });

  it("has nothing to show for an unnamed status", () => {
    expect(gitStatusMark("!!")).toBeNull();
    expect(gitStatusMarkForLetter("Z")).toBeNull();
  });
});

describe("gitTreeMarks", () => {
  const files = [
    { path: "src/a/one.ts", status: " M", staged: false },
    { path: "src/a/two.ts", status: "D ", staged: true },
    { path: "src/b.ts", status: "MM", staged: true },
    { path: "src/b.ts", status: "D ", staged: false },
    { path: "fresh/", status: "??", staged: false },
    { path: "lib/new/", status: "??", staged: false },
    { path: "lib/z.ts", status: "A ", staged: true },
    { path: "odd.bin", status: "UU", staged: false },
  ];
  const letter = (path: string, isDirectory = false) => gitTreeMarks(files)(path, isDirectory)?.label ?? null;

  it("gives a file its own status, the first git reported", () => {
    expect(letter("src/a/one.ts")).toBe("M");
    expect(letter("src/b.ts")).toBe("M");
    expect(letter("src/c.ts")).toBeNull();
    expect(letter("odd.bin")).toBeNull();
  });

  it("gives a folder the status of the first changed file beneath it", () => {
    expect(letter("src", true)).toBe("M");
    expect(letter("src/a", true)).toBe("M");
    expect(letter("lib", true)).toBe("U");
    expect(letter("sr", true)).toBeNull();
    expect(letter("docs", true)).toBeNull();
  });

  it("marks what sits in an untracked folder, at any depth", () => {
    expect(letter("fresh", true)).toBe("U");
    expect(letter("fresh/x/y.ts")).toBe("U");
    expect(letter("lib/new/x.ts")).toBe("U");
    expect(letter("freshly/x.ts")).toBeNull();
    expect(letter("fresh/x", true)).toBeNull();
  });

  // The rows of a large tree used to look through the whole list one by one.
  it("agrees with looking through the whole list for each row", () => {
    const slow = (path: string, isDirectory: boolean) => {
      const exact = files.find((f) => f.path.replace(/\/$/, "") === path);
      if (exact) return gitStatusMark(exact.status);
      if (!isDirectory) return files.some((f) => f.status === "??" && f.path.endsWith("/") && path.startsWith(f.path)) ? gitStatusMarkForLetter("U") : null;
      const child = files.find((f) => f.path.startsWith(`${path}/`));
      return child ? gitStatusMark(child.status) : null;
    };
    const marks = gitTreeMarks(files);
    const paths = files.flatMap(({ path }) => path.split("/").filter(Boolean).map((_, i, parts) => parts.slice(0, i + 1).join("/")));
    for (const path of [...paths, ...paths.map((p) => `${p}/inside.ts`)]) {
      for (const isDirectory of [true, false]) expect(marks(path, isDirectory), path).toEqual(slow(path, isDirectory));
    }
  });
});
