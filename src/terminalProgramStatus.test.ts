import { describe, expect, it } from "vitest";
import {
  clearActiveProgramStatuses, terminalStatusLabel, updateProgramStatuses,
} from "./terminalProgramStatus";

describe("OSC 7501 program status", () => {
  it("keeps child approval visible even while the parent is idle", () => {
    const root = updateProgramStatuses([], "state=idle:app=vibe");
    const child = updateProgramStatuses(root, "state=blocked:id=worker:kind=permission:msg=QXBwcm92ZQ");
    expect(child[1]?.message).toBe("Approve");
    expect(terminalStatusLabel(child)).toBe("vibe\u2003Needs approval");
    expect(updateProgramStatuses(child, "state=clear:id=worker")).toEqual(root);
  });

  it("drops live status at the shell prompt and preserves completed work", () => {
    const done = updateProgramStatuses([], "id=build:state=done");
    const running = updateProgramStatuses(done, "state=working:progress=42");
    expect(terminalStatusLabel(running)).toBe("Working 42%");
    expect(clearActiveProgramStatuses(running)).toEqual(done);
  });

  it("leaves existing records intact on invalid text and invalid ids", () => {
    const records = updateProgramStatuses([], "state=working:app=vibe");
    for (const report of ["state=done:title=Cg==", "state=done:msg=////", "state=done:id=", "state=done:id=a//b"]) {
      expect(updateProgramStatuses(records, report)).toBe(records);
    }
    expect(updateProgramStatuses(records, "future=1:broken:state=idle:state=done")).toEqual([
      expect.objectContaining({ state: "done", app: undefined }),
    ]);
  });
});
