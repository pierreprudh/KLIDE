import { beforeEach, describe, expect, it, vi } from "vitest";

const { listMock } = vi.hoisted(() => ({ listMock: vi.fn() }));
vi.mock("../../workspaceFs", () => ({ listWorkspaceFiles: listMock }));

import { listWorkspaceFiles } from "./workspaceFiles";

beforeEach(() => listMock.mockReset());

describe("listWorkspaceFiles", () => {
  it("delegates to the batched Rust IPC call", async () => {
    listMock.mockResolvedValue(["a.ts", "src/b.ts", "src/lib/c.ts"]);
    expect(await listWorkspaceFiles("/ws")).toEqual(["a.ts", "src/b.ts", "src/lib/c.ts"]);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(listMock).toHaveBeenCalledWith("/ws");
  });

  it("propagates errors from the Rust side", async () => {
    listMock.mockRejectedValueOnce(new Error("Invalid workspace root"));
    await expect(listWorkspaceFiles("/nonexistent")).rejects.toThrow("Invalid workspace root");
  });

  it("returns an empty list for an empty workspace", async () => {
    listMock.mockResolvedValue([]);
    expect(await listWorkspaceFiles("/ws")).toEqual([]);
  });
});
