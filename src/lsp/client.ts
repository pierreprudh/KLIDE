// One running language server: JSON-RPC over the Rust process bridge, and the
// text of the documents it was told about. Knows nothing about Monaco.

import { lspSend, lspStart, lspStop, type LspEvent, type LspServer, type LspStart } from "../ipc/lsp";
import type { Diagnostic, ServerCapabilities } from "./protocol";

export type LspTransport = {
  start: typeof lspStart;
  send: (id: number, messages: string[]) => Promise<void>;
  stop: (id: number) => Promise<void>;
};

const ipcTransport: LspTransport = { start: lspStart, send: lspSend, stop: lspStop };

export type ContentChange = { range?: { start: { line: number; character: number }; end: { line: number; character: number } }; text: string };

/** Why there is no server, or `null` once one runs. */
export type StartProblem = Exclude<LspStart, { status: "started" }>;

type RpcMessage = { id?: number | string | null; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string } };

/** A request that gets no answer in this long is given up on. */
const REQUEST_TIMEOUT_MS = 30_000;
/** How long typing must pause before errors are asked for again. */
const PULL_DELAY_MS = 300;

/** A path as a `file://` URI, each segment escaped. */
export function fileUri(path: string): string {
  const slashed = path.replace(/\\/g, "/");
  return `file://${slashed.startsWith("/") ? "" : "/"}${slashed.split("/").map(encodeURIComponent).join("/")}`;
}

/** What Klide can do, told to the server at the handshake. */
const CAPABILITIES = {
  general: { positionEncodings: ["utf-16"] },
  window: { workDoneProgress: true },
  workspace: { configuration: true, workspaceFolders: true, diagnostics: { refreshSupport: true } },
  textDocument: {
    synchronization: { didSave: true },
    publishDiagnostics: { tagSupport: { valueSet: [1, 2] } },
    hover: { contentFormat: ["markdown", "plaintext"] },
    definition: { linkSupport: true },
    typeDefinition: { linkSupport: true },
    implementation: { linkSupport: true },
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    signatureHelp: {
      signatureInformation: {
        documentationFormat: ["markdown", "plaintext"],
        parameterInformation: { labelOffsetSupport: true },
        activeParameterSupport: true,
      },
    },
    completion: {
      contextSupport: true,
      completionItem: {
        snippetSupport: true,
        documentationFormat: ["markdown", "plaintext"],
        insertReplaceSupport: true,
        labelDetailsSupport: true,
        tagSupport: { valueSet: [1] },
        resolveSupport: { properties: ["documentation", "detail", "additionalTextEdits"] },
      },
    },
  },
};

export class LspClient {
  capabilities: ServerCapabilities = {};
  /** Settles once: `null` when the server is ready, else why it is not. */
  readonly ready: Promise<StartProblem | null>;
  /** Fresh errors for one document, by the URI it was opened with. */
  onDiagnostics: (uri: string, diagnostics: Diagnostic[]) => void = () => {};
  /** A ready server's process ended without being asked to. */
  onExit: (detail: string) => void = () => {};
  /** The server started or finished reading the project. */
  onBusy: (busy: boolean) => void = () => {};

  private id: number | null = null;
  private live = true;
  private settled = false;
  private exitDetail = "";
  private nextRequest = 1;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private outbox: string[] = [];
  private sending = false;
  private documents = new Map<string, number>();
  private progress = new Set<string | number>();
  private pullTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly server: LspServer,
    readonly root: string,
    path: string,
    private readonly transport: LspTransport = ipcTransport,
  ) {
    this.ready = this.start(path)
      .catch((error: unknown): StartProblem => {
        // It may have exited mid-handshake; what it said beats "it stopped".
        const reason = this.exitDetail || (error instanceof Error ? error.message : String(error));
        this.stop();
        return { status: "unavailable", reason };
      })
      .finally(() => {
        this.settled = true;
      });
  }

  private async start(path: string): Promise<StartProblem | null> {
    const started = await this.transport.start(this.root, path, this.server, (event) => this.receive(event));
    if (started.status !== "started") {
      this.live = false;
      return started;
    }
    this.id = started.id;
    if (!this.live) {
      void this.transport.stop(started.id).catch(() => {});
      return { status: "unavailable", reason: "Stopped" };
    }
    const uri = fileUri(started.projectDir);
    // The Rust server sends its errors unasked, cargo's included; offering to
    // ask as well would split them between two channels.
    const { diagnostics: _pull, ...workspace } = CAPABILITIES.workspace;
    const capabilities =
      this.server === "typescript"
        ? { ...CAPABILITIES, textDocument: { ...CAPABILITIES.textDocument, diagnostic: {} } }
        : { ...CAPABILITIES, workspace };
    const result = await this.request<{ capabilities: ServerCapabilities }>("initialize", {
      processId: started.processId,
      clientInfo: { name: "Klide" },
      rootUri: uri,
      workspaceFolders: [{ uri, name: started.projectDir.split(/[\\/]/).pop() ?? "" }],
      capabilities,
      initializationOptions: started.initializationOptions,
    }, 60_000);
    this.capabilities = result.capabilities;
    this.notify("initialized", {});
    return null;
  }

  get running(): boolean {
    return this.live;
  }

  // ---- messages ----

  private receive(event: LspEvent) {
    if (event.type === "exit") {
      if (!this.live) return;
      this.exitDetail = event.detail;
      this.end();
      if (this.settled) this.onExit(event.detail);
      return;
    }
    let message: RpcMessage;
    try {
      message = JSON.parse(event.body) as RpcMessage;
    } catch {
      return;
    }
    if (message.method !== undefined) {
      if (message.id !== undefined && message.id !== null) this.answer(message);
      else this.heard(message.method, message.params);
      return;
    }
    const waiting = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
    if (!waiting) return;
    this.pending.delete(message.id as number);
    clearTimeout(waiting.timer);
    if (message.error) waiting.reject(new Error(message.error.message));
    else waiting.resolve(message.result);
  }

  /** The server asks Klide something. Klide keeps no per-server settings and
   *  lets no server edit files, so most answers are "nothing". */
  private answer({ id, method, params }: RpcMessage) {
    let result: unknown = null;
    if (method === "workspace/configuration") {
      result = ((params as { items?: unknown[] })?.items ?? []).map(() => null);
    } else if (method === "workspace/applyEdit") {
      result = { applied: false };
    } else if (method === "workspace/diagnostic/refresh") {
      this.pullSoon();
    }
    this.post({ id, result });
  }

  private heard(method: string, params: unknown) {
    if (method === "textDocument/publishDiagnostics") {
      const { uri, diagnostics } = params as { uri: string; diagnostics: Diagnostic[] };
      // A server that answers when asked owns the document's list.
      if (!this.capabilities.diagnosticProvider) this.onDiagnostics(uri, diagnostics);
    } else if (method === "$/progress") {
      const { token, value } = params as { token: string | number; value?: { kind?: string } };
      if (value?.kind === "begin") this.progress.add(token);
      else if (value?.kind === "end") this.progress.delete(token);
      this.onBusy(this.progress.size > 0);
    }
  }

  private post(message: RpcMessage) {
    if (!this.live) return;
    this.outbox.push(JSON.stringify({ jsonrpc: "2.0", ...message }));
    void this.flush();
  }

  /** One call at a time: edits must reach the server in the order typed. */
  private async flush() {
    if (this.sending || this.id === null) return;
    this.sending = true;
    try {
      while (this.live && this.outbox.length > 0) {
        await this.transport.send(this.id, this.outbox.splice(0));
      }
    } catch {
      // The process is gone; its exit event says so.
    } finally {
      this.sending = false;
    }
  }

  request<T>(method: string, params: unknown, timeout = REQUEST_TIMEOUT_MS): Promise<T> {
    if (!this.live) return Promise.reject(new Error("The language server has stopped"));
    const id = this.nextRequest++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.cancel(id);
        reject(new Error(`${method} timed out`));
      }, timeout);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.post({ id, method, params });
    });
  }

  private cancel(id: number) {
    this.pending.delete(id);
    this.notify("$/cancelRequest", { id });
  }

  private notify(method: string, params: unknown) {
    this.post({ method, params });
  }

  // ---- documents ----

  isOpen(uri: string): boolean {
    return this.documents.has(uri);
  }

  get openCount(): number {
    return this.documents.size;
  }

  open(uri: string, languageId: string, text: string) {
    this.documents.set(uri, 1);
    this.notify("textDocument/didOpen", { textDocument: { uri, languageId, version: 1, text } });
    this.pullSoon();
  }

  change(uri: string, contentChanges: ContentChange[]) {
    const version = this.documents.get(uri);
    if (version === undefined) return;
    this.documents.set(uri, version + 1);
    this.notify("textDocument/didChange", { textDocument: { uri, version: version + 1 }, contentChanges });
    this.pullSoon();
  }

  save(uri: string) {
    if (!this.documents.has(uri)) return;
    this.notify("textDocument/didSave", { textDocument: { uri } });
    this.pullSoon();
  }

  close(uri: string) {
    if (!this.documents.delete(uri)) return;
    this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  /** Ask for every open document's errors again, once typing pauses: an edit
   *  in one file can break another. For servers that answer rather than tell. */
  pullSoon() {
    if (!this.capabilities.diagnosticProvider || !this.live) return;
    if (this.pullTimer) clearTimeout(this.pullTimer);
    this.pullTimer = setTimeout(() => {
      this.pullTimer = null;
      for (const uri of this.documents.keys()) void this.pull(uri);
    }, PULL_DELAY_MS);
  }

  private async pull(uri: string) {
    const version = this.documents.get(uri);
    try {
      const report = await this.request<{ kind: string; items?: Diagnostic[] } | null>("textDocument/diagnostic", {
        textDocument: { uri },
      });
      // Typed since: these positions are already wrong, and another ask is on its way.
      if (report?.kind === "full" && this.documents.get(uri) === version) this.onDiagnostics(uri, report.items ?? []);
    } catch {
      /* Asked again on the next edit. */
    }
  }

  // ---- the end ----

  private end() {
    this.live = false;
    if (this.pullTimer) clearTimeout(this.pullTimer);
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error("The language server has stopped"));
    }
    this.pending.clear();
    this.documents.clear();
    this.outbox = [];
  }

  stop() {
    if (!this.live) return;
    const id = this.id;
    this.end();
    if (id !== null) void this.transport.stop(id).catch(() => {});
  }
}
