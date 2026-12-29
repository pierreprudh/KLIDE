import { describe, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import { bindVisibleStatusQueries, observeTerminalStatus } from "./terminalStatusObserver";
import { addTerminal, getTerminals } from "./terminals";
import { PROGRAM_STATUS_REPLY, terminalStatusLabel } from "./terminalProgramStatus";

const { invoke, listeners } = vi.hoisted(() => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./tauriEvents", () => ({
  listen: async (name: string, callback: (event: { payload: unknown }) => void) => {
    listeners.set(name, callback);
    return () => listeners.delete(name);
  },
}));

describe("terminal status observer", () => {
  it("negotiates on the source PTY and tracks status for detached tabs", async () => {
    const source = addTerminal();
    const other = addTerminal();
    await observeTerminalStatus(source);
    await observeTerminalStatus(other);
    const write = (chunk: string) => listeners.get("pty:data")?.({ payload: { id: source, chunk } });
    const label = () => terminalStatusLabel(getTerminals().tabs.find((tab) => tab.id === source)?.programStatuses ?? []);
    write("\x1b]75");
    write("01;?\x1b\\\x1b]7501;state=blocked:app=vibe:kind=permission\x07");
    await vi.waitFor(() => expect(label()).toBe("vibe\u2003Needs approval"));
    expect(invoke).toHaveBeenCalledExactlyOnceWith("pty_write", { id: source, data: PROGRAM_STATUS_REPLY });
    expect(getTerminals().tabs.find((tab) => tab.id === other)?.programStatuses).toBeUndefined();

    write("\x1b]133;A\x07");
    await vi.waitFor(() => expect(label()).toBeUndefined());
    write("\x1b]7501;state=done\x07");
    await vi.waitFor(() => expect(label()).toBe("Done"));
    write("\x1bc");
    await vi.waitFor(() => expect(label()).toBeUndefined());

    const view = new Terminal({ allowProposedApi: true });
    const unbind = bindVisibleStatusQueries(source, view);
    const query = "\x1b]7501;?\x07";
    write(query);
    await new Promise<void>((resolve) => view.write(query, resolve));
    expect(invoke).toHaveBeenCalledTimes(2);
    unbind();
    view.dispose();

    const report = "pid=10:time=1795543200:argv=dmliZQ==:mac=" + "a".repeat(64);
    const clear = "pid=10:time=1795543200:clear=1:mac=" + "b".repeat(64);
    write("\x1b]7577;" + report + "\x1b\\\x1b]7577;" + clear + "\x07");
    await vi.waitFor(() => {
      expect(invoke.mock.calls.slice(-2)).toEqual([
        ["pty_resume_report", { id: source, body: report }],
        ["pty_resume_report", { id: source, body: clear }],
      ]);
    });

    listeners.get("pty:exit")?.({ payload: source });
    expect(getTerminals().tabs.map((tab) => tab.id)).toEqual([other]);
  });
});
