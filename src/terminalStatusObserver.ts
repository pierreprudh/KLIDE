import { Terminal } from "@xterm/xterm";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "./tauriEvents";
import { getTerminals, subscribeTerminals, terminalExited, updateTerminalProgramStatuses } from "./terminals";
import {
  clearActiveProgramStatuses, PROGRAM_STATUS_REPLY, updateProgramStatuses,
} from "./terminalProgramStatus";

// One detached parser per shell. The visible xterm can unmount on a tab switch
// while the PTY and its status stream keep running.
const parsers = new Map<string, Terminal>();
const visibleParsers = new Map<string, Terminal>();
let listenersReady: Promise<void> | undefined;

function replyToStatusQuery(id: string) {
  void invoke("pty_write", { id, data: PROGRAM_STATUS_REPLY }).catch(() => {});
}

/** Reply in the visible parser's input order, before its device attributes reply. */
export function bindVisibleStatusQueries(id: string, terminal: Terminal): () => void {
  visibleParsers.set(id, terminal);
  const handler = terminal.parser.registerOscHandler(7501, (body) => {
    if (body === "?" && visibleParsers.get(id) === terminal) replyToStatusQuery(id);
    return true;
  });
  return () => {
    handler.dispose();
    if (visibleParsers.get(id) === terminal) visibleParsers.delete(id);
  };
}

export async function observeTerminalStatus(id: string): Promise<void> {
  listenersReady ??= Promise.all([
    listen<{ id: string; chunk: string }>("pty:data", ({ payload }) => {
      parsers.get(payload.id)?.write(payload.chunk);
    }),
    listen<string>("pty:exit", ({ payload }) => terminalExited(payload)),
  ]).then(() => {
    subscribeTerminals(() => {
      for (const [id, parser] of parsers) {
        if (getTerminals().tabs.some((tab) => tab.id === id)) continue;
        parser.dispose();
        parsers.delete(id);
      }
    });
  });
  await listenersReady;
  if (parsers.has(id) || !getTerminals().tabs.some((tab) => tab.id === id)) return;

  const terminal = new Terminal({ allowProposedApi: true, cols: 2, rows: 2, scrollback: 0 });
  terminal.parser.registerOscHandler(7501, (body) => {
    if (body === "?") {
      if (!visibleParsers.has(id)) replyToStatusQuery(id);
    } else {
      updateTerminalProgramStatuses(id, (records) => updateProgramStatuses(records, body));
    }
    return true;
  });
  let reports = Promise.resolve();
  terminal.parser.registerOscHandler(7577, (body) => {
    // Match Rust's input bound and preserve report/clear order over IPC.
    if (body.length <= 2040 && body.includes(":mac=")) {
      reports = reports.then(() => invoke<void>("pty_resume_report", { id, body })).catch(() => {});
    }
    return true;
  });
  terminal.parser.registerOscHandler(133, (body) => {
    if (body.split(";", 1)[0] === "A") {
      updateTerminalProgramStatuses(id, clearActiveProgramStatuses);
    }
    return false;
  });
  terminal.parser.registerEscHandler({ final: "c" }, () => {
    updateTerminalProgramStatuses(id, (records) => records.length ? [] : records);
    return false;
  });
  parsers.set(id, terminal);
}
