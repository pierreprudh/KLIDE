import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LspEvent, LspStart } from "../ipc/lsp";
import { fileUri, LspClient, type LspTransport } from "./client";

type Message = { id?: number; method?: string; params?: any; result?: any };

/** A server on the other end of the bridge, answering what `reply` answers. */
function fakeServer(reply: Record<string, unknown> = {}, start?: LspStart) {
  const heard: Message[] = [];
  let emit: (event: LspEvent) => void = () => {};
  const say = (message: unknown) => emit({ type: "message", body: JSON.stringify(message) });
  const answers: Record<string, unknown> = { initialize: { capabilities: {} }, ...reply };
  const transport: LspTransport = {
    start: async (_root, _path, _server, onEvent) => {
      emit = onEvent;
      return start ?? { status: "started", id: 7, projectDir: "/p/a b", processId: 1, initializationOptions: { x: 1 } };
    },
    send: vi.fn(async (_id: number, messages: string[]) => {
      for (const text of messages) {
        const message = JSON.parse(text) as Message;
        heard.push(message);
        if (message.id !== undefined && message.method && message.method in answers) {
          say({ id: message.id, result: answers[message.method] });
        }
      }
    }),
    stop: vi.fn(async () => {}),
  };
  return {
    heard,
    say,
    transport,
    exit: (detail: string) => emit({ type: "exit", detail }),
    methods: () => heard.map((message) => message.method),
  };
}

const connect = (fake: ReturnType<typeof fakeServer>, server: "typescript" | "rust" = "typescript") =>
  new LspClient(server, "/p/a b", "/p/a b/x.ts", fake.transport);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("the handshake", () => {
  it("initializes with the project folder and the server's options, then says so", async () => {
    const fake = fakeServer();
    expect(await connect(fake).ready).toBeNull();
    await settle();
    expect(fake.methods()).toEqual(["initialize", "initialized"]);
    expect(fake.heard[0].params).toMatchObject({ rootUri: "file:///p/a%20b", initializationOptions: { x: 1 } });
  });

  it("passes on why no server started", async () => {
    const problem = { status: "unavailable", reason: "no node" } as const;
    expect(await connect(fakeServer({}, problem)).ready).toEqual(problem);
  });

  it("reports what a server said when it dies before answering, once", async () => {
    const fake = fakeServer({ initialize: undefined });
    fake.transport.send = async () => fake.exit("Unknown binary 'rust-analyzer'");
    const client = connect(fake);
    const onExit = vi.fn();
    client.onExit = onExit;
    expect(await client.ready).toEqual({ status: "unavailable", reason: "Unknown binary 'rust-analyzer'" });
    expect(onExit).not.toHaveBeenCalled();
  });
});

describe("messages", () => {
  it("never has two sends in flight, so edits arrive in the order typed", async () => {
    const fake = fakeServer();
    const client = connect(fake);
    await client.ready;
    await settle();
    const release: (() => void)[] = [];
    const batches: string[][] = [];
    fake.transport.send = (_id, messages) => {
      batches.push(messages);
      return new Promise((resolve) => release.push(resolve));
    };
    client.open("file:///a.ts", "typescript", "");
    client.change("file:///a.ts", [{ text: "1" }]);
    client.change("file:///a.ts", [{ text: "2" }]);
    expect(batches).toHaveLength(1);
    release[0]();
    await settle();
    expect(batches).toHaveLength(2);
    expect(batches[1].map((text) => JSON.parse(text).params.textDocument.version)).toEqual([2, 3]);
  });

  it("answers the server's questions and refuses its edits", async () => {
    const fake = fakeServer();
    await connect(fake).ready;
    fake.say({ id: 1, method: "workspace/configuration", params: { items: [{}, {}] } });
    fake.say({ id: 2, method: "workspace/applyEdit", params: {} });
    await settle();
    expect(fake.heard.slice(-2)).toMatchObject([
      { id: 1, result: [null, null] },
      { id: 2, result: { applied: false } },
    ]);
  });

  it("fails what was waiting when the server dies", async () => {
    const fake = fakeServer();
    const client = connect(fake);
    await client.ready;
    const onExit = vi.fn();
    client.onExit = onExit;
    const waiting = expect(client.request("textDocument/hover", {})).rejects.toThrow("stopped");
    fake.exit("boom");
    await waiting;
    expect(onExit).toHaveBeenCalledWith("boom");
    expect(client.running).toBe(false);
  });
});

describe("errors", () => {
  const problem = { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: "no" };

  it("takes the ones a server announces", async () => {
    const fake = fakeServer();
    const client = connect(fake, "rust");
    const seen = vi.fn();
    client.onDiagnostics = seen;
    await client.ready;
    fake.say({ method: "textDocument/publishDiagnostics", params: { uri: "file:///a.rs", diagnostics: [problem] } });
    expect(seen).toHaveBeenCalledWith("file:///a.rs", [problem]);
  });

  it("asks a server that waits to be asked, once typing pauses", async () => {
    const fake = fakeServer({
      initialize: { capabilities: { diagnosticProvider: {} } },
      "textDocument/diagnostic": { kind: "full", items: [problem] },
    });
    const client = connect(fake);
    const seen = vi.fn();
    client.onDiagnostics = seen;
    await client.ready;
    client.open("file:///a.ts", "typescript", "");
    await vi.advanceTimersByTimeAsync(200);
    client.change("file:///a.ts", [{ text: "x" }]);
    await vi.advanceTimersByTimeAsync(200);
    expect(seen).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(fake.methods().filter((method) => method === "textDocument/diagnostic")).toHaveLength(1);
  });
});

it("escapes a path into a URI", () => {
  expect(fileUri("/a b/#c.ts")).toBe("file:///a%20b/%23c.ts");
  expect(fileUri("C:\\x\\y.ts")).toBe("file:///C%3A/x/y.ts");
});
