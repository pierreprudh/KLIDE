import { GAP } from "./gap";

const segment = /^[A-Za-z0-9_.+-]{1,32}$/;
const states = ["idle", "working", "done", "blocked", "error", "clear"] as const;
const kinds = ["permission", "question", "auth"] as const;
type State = Exclude<(typeof states)[number], "clear">;
type Kind = (typeof kinds)[number];

export type ProgramStatus = {
  id: string;
  state: State;
  kind?: Kind;
  app?: string;
  title?: string;
  message?: string;
  progress?: number;
};

export const PROGRAM_STATUS_REPLY = "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";
const utf8 = new TextDecoder("utf-8", { fatal: true });

function decodeText(encoded: string, limit: number): string {
  const decoded = atob(encoded);
  if (decoded.length > limit) throw new Error("Status text is too long");
  const text = utf8.decode(Uint8Array.from(decoded, (char) => char.charCodeAt(0)));
  if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) throw new Error("Status text contains controls");
  // Strip invisible directional overrides before showing PTY text in the UI.
  return text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function updateProgramStatuses(
  records: readonly ProgramStatus[],
  body: string,
): readonly ProgramStatus[] {
  // Reserve room for the OSC prefix and either terminator.
  if (body.length > 4087 || /[^\x00-\x7f]/.test(body)) return records;
  const pairs = new Map<string, string>();
  for (const pair of body.split(":")) {
    const match = /^([a-z]+)\s*=\s*([A-Za-z0-9_.,+/=-]*)$/.exec(pair.trim());
    if (!match) continue;
    const [, key, value] = match;
    if (key.length > 16) return records;
    pairs.set(key, value);
  }

  const state = states.find((value) => value === pairs.get("state"));
  if (!state) return records;
  const id = pairs.get("id") ?? "";
  if (pairs.has("id")) {
    const segments = id.split("/");
    if (id.length > 128 || segments.length > 8 || !segments.every((part) => segment.test(part))) {
      return records;
    }
  }

  const app = pairs.get("app");
  const title = pairs.get("title");
  const message = pairs.get("msg");
  if ((app?.length ?? 0) > 32 || (title?.length ?? 0) > 256 || (message?.length ?? 0) > 2732) {
    return records;
  }
  try {
    const decodedTitle = title === undefined ? undefined : decodeText(title, 192);
    const decodedMessage = message === undefined ? undefined : decodeText(message, 2048);
    if (state === "clear") {
      const remaining = id ? records.filter((record) => record.id !== id && !record.id.startsWith(id + "/")) : [];
      return remaining.length === records.length ? records : remaining;
    }
    const kind = state === "blocked" ? kinds.find((value) => value === pairs.get("kind")) : undefined;
    const rawProgress = pairs.get("progress") ?? "";
    const progress = (state === "blocked" || state === "working") && /^\d+$/.test(rawProgress)
      && Number(rawProgress) <= 100 ? Number(rawProgress) : undefined;
    const remaining = records.filter((record) => record.id !== id);
    return [...remaining.slice(-255), {
      id, state, kind, progress,
      app: app && segment.test(app) ? app : undefined,
      title: decodedTitle,
      message: decodedMessage,
    }];
  } catch {
    return records;
  }
}

export function clearActiveProgramStatuses(records: readonly ProgramStatus[]): readonly ProgramStatus[] {
  const remaining = records.filter(({ state }) => state === "done" || state === "error");
  return remaining.length === records.length ? records : remaining;
}

const priority: Record<State, number> = { idle: 0, done: 1, working: 2, error: 3, blocked: 4 };

export function terminalStatusLabel(records: readonly ProgramStatus[]): string | undefined {
  let selected: ProgramStatus | undefined;
  for (const record of records) {
    if (!selected || priority[record.state] >= priority[selected.state]) selected = record;
  }
  if (!selected) return;

  let app = selected.app;
  let parentId = selected.id;
  while (!app && parentId) {
    parentId = parentId.slice(0, Math.max(0, parentId.lastIndexOf("/")));
    app = records.find(({ id }) => id === parentId)?.app;
  }
  const stateLabel = {
    idle: "Idle",
    working: "Working",
    done: "Done",
    blocked: selected.kind
      ? { permission: "Needs approval", question: "Needs input", auth: "Needs sign-in" }[selected.kind]
      : "Waiting",
    error: "Failed",
  }[selected.state];
  const subject = selected.title || app;
  const progress = selected.progress === undefined ? "" : ` ${selected.progress}%`;
  return `${subject ? subject + GAP : ""}${stateLabel}${progress}`;
}
