import { beforeEach, describe, expect, it, vi } from "vitest";

const confirm = vi.hoisted(() => vi.fn());
const notify = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm }));
vi.mock("./toast", () => ({ notify }));

import { confirmAction } from "./confirmAction";

describe("asking before something hard to undo", () => {
  beforeEach(() => { confirm.mockReset(); notify.mockReset(); });

  it("is true only on a yes, with the action on the button", async () => {
    confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await confirmAction("It goes.", { title: "Discard?", action: "Discard" })).toBe(true);
    expect(confirm).toHaveBeenCalledWith("It goes.", { title: "Discard?", kind: "warning", okLabel: "Discard" });
    expect(await confirmAction("It goes.", { title: "Discard?" })).toBe(false);
    expect(confirm).toHaveBeenLastCalledWith("It goes.", { title: "Discard?", kind: "warning" });
  });

  it("is a no, out loud, when the dialog cannot open", async () => {
    confirm.mockRejectedValue(new Error("command not found"));
    expect(await confirmAction("It goes.", { title: "Discard?" })).toBe(false);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("took that as a no"), { tone: "error" });
  });
});
