import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import rust from "../src-tauri/src/workspace.rs?raw";
import { isWriteConflict, writeWorkspaceTextFile } from "./workspaceFs";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
beforeEach(() => vi.mocked(invoke).mockClear());

it("says what it last saw only when the caller knows", async () => {
  const sent = () => vi.mocked(invoke).mock.lastCall;
  await writeWorkspaceTextFile("/w", "a.md", "new");
  expect(sent()).toEqual(["write_text_file", { workspaceRoot: "/w", path: "/w/a.md", content: "new" }]);
  await writeWorkspaceTextFile("/w", "a.md", "new", "");
  expect(sent()?.[1]).toMatchObject({ lastSeen: { text: "" } });
  await writeWorkspaceTextFile("/w", "a.md", "new", null);
  expect(sent()?.[1]).toMatchObject({ lastSeen: { text: null } });
});

it("knows a conflict by the words Rust ends it with", () => {
  const ending = rust.match(/pub const WRITE_CONFLICT: &str = "(.+)";/)?.[1];
  expect(ending).toBeTruthy();
  expect(isWriteConflict(`a.md changed on disk since it was read, ${ending}`)).toBe(true);
  expect(isWriteConflict("Unable to write a.md: Permission denied")).toBe(false);
});
