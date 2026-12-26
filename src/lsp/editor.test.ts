import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** As much of Monaco as sessions need: models by address, and their markers. */
const fake = vi.hoisted(() => {
  const models = new Map<string, any>();
  const markers = new Map<string, unknown[]>();
  const created: ((model: any) => void)[] = [];
  const disposing: ((model: any) => void)[] = [];
  const nothing = () => ({ dispose() {} });
  const uri = (text: string) => ({ scheme: "file", fsPath: text.slice("file://".length), toString: () => text });
  const defaults = { setModeConfiguration() {}, setDiagnosticsOptions() {} };
  return {
    models,
    markers,
    addModel(path: string) {
      const typed: ((event: unknown) => void)[] = [];
      const model = {
        uri: uri(`file://${path}`),
        getValue: () => "text",
        isAttachedToEditor: () => false,
        dispose() {
          disposing.forEach((heard) => heard(model));
          models.delete(model.uri.toString());
        },
        onDidChangeContent: (heard: (event: unknown) => void) => typed.push(heard),
        type: () => typed.forEach((heard) => heard({ isFlush: true, changes: [] })),
      };
      models.set(model.uri.toString(), model);
      created.forEach((heard) => heard(model));
      return model;
    },
    monaco: {
      Uri: { file: (path: string) => uri(`file://${path}`), parse: uri },
      MarkerSeverity: { Error: 8, Warning: 4 },
      typescript: { typescriptDefaults: defaults, javascriptDefaults: defaults },
      editor: {
        getModel: (at: { toString(): string }) => models.get(at.toString()) ?? null,
        getModels: () => [...models.values()],
        getEditors: () => [],
        setModelMarkers: (model: any, _owner: string, list: unknown[]) => markers.set(model.uri.toString(), list),
        getModelMarkers: ({ resource }: any) => markers.get(resource.toString()) ?? [],
        onDidCreateModel: (heard: (model: any) => void) => created.push(heard),
        onWillDisposeModel: (heard: (model: any) => void) => disposing.push(heard),
        onDidChangeMarkers: nothing,
        onDidCreateEditor: nothing,
        registerEditorOpener: nothing,
      },
      languages: new Proxy({}, { get: () => nothing }),
    },
  };
});
vi.mock("monaco-editor", () => fake.monaco);
vi.mock("monaco-editor/languages/features/typescript/tsMode.js", () => ({}));
vi.mock("./convert", async (real) => ({ ...(await real<object>()), fromDiagnostic: () => ({ severity: 8 }) }));
vi.mock("./status", async (real) => ({ ...(await real<object>()), setLanguageStatus: (next: unknown) => (status = next) }));

import { resetForTests, setOpenTabs } from "./editor";

let status: unknown = null;
let started = 0;
let stopped = 0;
let say: (message: unknown) => void = () => {};
const MINUTE = 60_000;
const file = "/p/main.rs";

const show = (activePath: string | null) =>
  setOpenTabs({ root: "/p", tabs: activePath ? [{ path: activePath, dirty: false }] : [], activePath, enabled: true, async onOpenFile() {} });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { addEventListener() {} });
  started = stopped = 0;
  fake.models.clear();
  fake.markers.clear();
  resetForTests({
    start: async (_root, _path, _server, onEvent) => {
      say = (message) => onEvent({ type: "message", body: JSON.stringify(message) });
      return { status: "started", id: ++started, projectDir: "/p", processId: 1, initializationOptions: {} };
    },
    send: async (_id, messages) => {
      for (const { id, method } of messages.map((body) => JSON.parse(body))) {
        if (method === "initialize") say({ id, result: { capabilities: {} } });
      }
    },
    stop: async () => void stopped++,
  });
});
afterEach(() => {
  resetForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a server nobody uses", () => {
  async function open() {
    show(file);
    const model = fake.addModel(file);
    await vi.advanceTimersByTimeAsync(0);
    say({ method: "textDocument/publishDiagnostics", params: { uri: `file://${file}`, diagnostics: [{}] } });
    return model;
  }

  it("stops after half an hour with its file still open, and keeps the errors it found", async () => {
    await open();
    await vi.advanceTimersByTimeAsync(29 * MINUTE);
    expect([started, stopped]).toEqual([1, 0]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([started, stopped]).toEqual([1, 1]);
    expect(status).toEqual({ state: "paused" });
    expect(fake.markers.get(`file://${file}`)).toHaveLength(1);
  });

  it("stays while someone types", async () => {
    const model = await open();
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
      model.type();
    }
    expect([started, stopped]).toEqual([1, 0]);
  });

  it("starts again at the first edit, and only then", async () => {
    const model = await open();
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    show(file);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(started).toBe(1);
    model.type();
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toBe(2);
    expect(status).toEqual({ state: "ready", errors: 1, warnings: 0 });
  });

  it("still stops five minutes after its last tab closes", async () => {
    await open();
    show(null);
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(stopped).toBe(0);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(stopped).toBe(1);
  });
});
