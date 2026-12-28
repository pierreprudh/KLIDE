// Code intelligence for the editor: which language server covers which open
// tab, and Monaco's providers on top of them.
//
// A tab's Monaco model is named by its file (`modelUri`), and that name is
// what the servers know it by. A server starts with the first tab that needs
// it and stops a while after the last one closes, or when nobody has touched
// its files for longer: a server keeps the whole project in memory (2 GB for
// rust-analyzer on Klide itself). Touching a file starts it again.
//
// Where no server runs (a restricted folder, a project without TypeScript),
// TypeScript and JavaScript fall back to Monaco's own worker, which sees one
// file at a time.

import * as monaco from "monaco-editor";
import * as tsMode from "monaco-editor/languages/features/typescript/tsMode.js";
import type { LspServer } from "../ipc/lsp";
import { detectLanguage } from "../editorLanguage";
import { readWorkspaceTextFile, workspacePath } from "../workspaceFs";
import { LspClient, type LspTransport, type StartProblem } from "./client";
import {
  fromCompletion,
  fromDiagnostic,
  fromHover,
  fromRange,
  fromSignatureHelp,
  fromSymbol,
  fromTextEdit,
  toLocations,
  toPosition,
  toRange,
} from "./convert";
import type {
  CompletionItem,
  CompletionList,
  DocumentSymbol,
  Hover,
  Location,
  LocationLink,
  SignatureHelp,
  TextEdit,
} from "./protocol";
import { setLabelRoot } from "./labels";
import { setLanguageStatus } from "./status";

const MARKERS = "klide-lsp";
const LANGUAGES = ["typescript", "javascript", "rust"];
/** A server with no open file is kept this long, for the next one. */
const IDLE_STOP_MS = 5 * 60_000;
/** A server whose open files nobody touches is kept this long. */
const UNUSED_STOP_MS = 30 * 60_000;
/** A server that keeps dying is left alone after this many restarts. */
const MAX_RESTARTS = 3;
/** Files read only to be peeked at, kept open at most. */
const MAX_PEEKED = 60;

export type OpenTab = { path: string; dirty: boolean };
type OpenFile = (path: string, position?: { line: number; column: number }, root?: string) => Promise<void>;

type Session = {
  key: string;
  client: LspClient;
  problem: StartProblem | null;
  ready: boolean;
  busy: boolean;
  /** The wait before it is stopped, and whether that is the wait for a server
   *  with no file open. */
  stopping: { timer: ReturnType<typeof setTimeout>; empty: boolean } | null;
};

const sessions = new Map<string, Session>();
const restarts = new Map<string, number>();
/** Servers stopped for lack of use, by session key, until a file is touched. */
const paused = new Set<string>();
/** Which session has a document open, by model URI. */
const attached = new Map<string, Session>();
/** Servers that have explained something: from then on, no answer means there
 *  is nothing to say. Before it, a busy one is still reading the project. */
const answered = new WeakSet<LspClient>();
/** Models made to show a place in a file that has no tab. */
const peeked = new Set<string>();

let enabled = true;
let root: string | null = null;
let tabs: OpenTab[] = [];
/** The open tabs' own spelling of their paths, by model URI. */
let tabPaths = new Map<string, string>();
let active: string | null = null;
let openFile: OpenFile | null = null;
let transport: LspTransport | undefined;

// ---- names -----------------------------------------------------------------

/** The model a file is edited in. */
export function modelUri(workspaceRoot: string | null, path: string): string {
  return monaco.Uri.file(workspaceRoot ? workspacePath(workspaceRoot, path) : path).toString();
}

const sameUri = (uri: string) => monaco.Uri.parse(uri).toString();

function serverFor(path: string): LspServer | null {
  if (/\.([cm]?[jt]s|[jt]sx)$/i.test(path)) return "typescript";
  return /\.rs$/i.test(path) ? "rust" : null;
}

function languageId(path: string): string {
  if (/\.tsx$/i.test(path)) return "typescriptreact";
  if (/\.jsx$/i.test(path)) return "javascriptreact";
  if (/\.[cm]?ts$/i.test(path)) return "typescript";
  return /\.rs$/i.test(path) ? "rust" : "javascript";
}

const sessionKey = (server: LspServer, folder: string) => `${server}\n${folder}`;
const inside = (folder: string, path: string) => path.startsWith(`${folder.replace(/\/+$/, "")}/`);

// ---- sessions --------------------------------------------------------------

function sessionFor(folder: string, path: string, server: LspServer): Session {
  const key = sessionKey(server, folder);
  const existing = sessions.get(key);
  if (existing) return existing;
  const client = new LspClient(server, folder, path, transport);
  const session: Session = { key, client, problem: null, ready: false, busy: false, stopping: null };
  sessions.set(key, session);
  client.onDiagnostics = (uri, diagnostics) => {
    const model = monaco.editor.getModel(monaco.Uri.parse(uri));
    // Monaco's markers belong to a model; a file with no tab has nowhere to show them.
    if (model && attached.get(model.uri.toString()) === session) {
      monaco.editor.setModelMarkers(model, MARKERS, diagnostics.map(fromDiagnostic));
    }
  };
  client.onBusy = (busy) => {
    session.busy = busy;
    publishStatus();
  };
  client.onExit = (detail) => {
    const count = (restarts.get(key) ?? 0) + 1;
    restarts.set(key, count);
    dropSession(session);
    if (count > MAX_RESTARTS) {
      session.problem = { status: "unavailable", reason: detail || "The language server keeps stopping" };
      sessions.set(key, session);
      publishStatus();
    } else {
      sync();
    }
  };
  void client.ready.then((problem) => {
    if (sessions.get(key) !== session) return;
    session.problem = problem;
    session.ready = problem === null;
    sync();
  });
  return session;
}

/** Forget a session and everything on screen that came from it, or keep the
 *  errors it found last. */
function dropSession(session: Session, keepErrors = false) {
  if (session.stopping) clearTimeout(session.stopping.timer);
  if (sessions.get(session.key) === session) sessions.delete(session.key);
  for (const [uri, owner] of [...attached]) {
    if (owner !== session) continue;
    attached.delete(uri);
    if (keepErrors) continue;
    const model = monaco.editor.getModel(monaco.Uri.parse(uri));
    if (model) monaco.editor.setModelMarkers(model, MARKERS, []);
  }
  session.client.stop();
}

/** Nobody has used this server's files for a while: give its memory back. */
function pause(session: Session) {
  paused.add(session.key);
  dropSession(session, true);
  sync();
}

/** Someone is working in this document: its server starts again if it was
 *  stopped, and stays. */
function touch(uri: string) {
  const session = attached.get(uri);
  if (session) return stopLater(session);
  const path = tabPaths.get(uri);
  const server = path ? serverFor(path) : null;
  if (server && root && paused.delete(sessionKey(server, root))) sync();
}

/** Start the wait before a server is stopped over again. */
function stopLater(session: Session) {
  if (session.stopping) clearTimeout(session.stopping.timer);
  const empty = session.client.openCount === 0;
  const timer = empty
    ? setTimeout(() => dropSession(session), IDLE_STOP_MS)
    : setTimeout(() => pause(session), UNUSED_STOP_MS);
  session.stopping = { timer, empty };
}

/** Bring the servers in line with the open tabs. Safe to call any time. */
function sync() {
  if (enabled && root) {
    for (const [uri, path] of tabPaths) {
      const model = monaco.editor.getModel(monaco.Uri.parse(uri));
      const absolute = workspacePath(root, path);
      const server = serverFor(path);
      // A tab kept from another project stays with the server it had.
      if (!model || !server || attached.has(uri) || !inside(root, absolute)) continue;
      if (paused.has(sessionKey(server, root))) continue;
      const session = sessionFor(root, absolute, server);
      if (!session.ready) continue;
      attached.set(uri, session);
      session.client.open(uri, languageId(path), model.getValue());
    }
  }
  for (const session of sessions.values()) {
    // The first tab opened or the last one closed: the other wait applies.
    if (session.ready && session.stopping?.empty !== (session.client.openCount === 0)) stopLater(session);
  }
  silenceWorker(
    [...sessions.values()].some((session) => session.ready && session.client.server === "typescript") ||
      [...paused].some((key) => key.startsWith("typescript")),
  );
  publishStatus();
}

let workerSilent = false;

/** The server reports syntax errors as well; two underlines say nothing more. */
function silenceWorker(silent: boolean) {
  if (silent === workerSilent) return;
  workerSilent = silent;
  for (const defaults of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
    defaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: silent });
  }
}

function detach(uri: string) {
  attached.get(uri)?.client.close(uri);
  attached.delete(uri);
}

function publishStatus() {
  const path = active && tabPaths.get(active);
  const server = path ? serverFor(path) : null;
  if (!enabled || !root || !active || !path || !server) return setLanguageStatus(null);
  const key = sessionKey(server, root);
  const session = attached.get(active) ?? sessions.get(key);
  if (!session) return setLanguageStatus(paused.has(key) ? { state: "paused" } : null);
  if (session.problem) {
    const reason =
      session.problem.status === "untrusted"
        ? "Trust this folder to turn on code intelligence"
        : session.problem.reason;
    return setLanguageStatus({ state: "off", reason });
  }
  if (!session.ready || session.busy) return setLanguageStatus({ state: "starting" });
  const markers = monaco.editor.getModelMarkers({ owner: MARKERS, resource: monaco.Uri.parse(active) });
  const count = (severity: monaco.MarkerSeverity) => markers.filter((marker) => marker.severity === severity).length;
  setLanguageStatus({
    state: "ready",
    errors: count(monaco.MarkerSeverity.Error),
    warnings: count(monaco.MarkerSeverity.Warning),
  });
}

/** The server for a document, once it is up; `null` when there is none. */
async function clientFor(model: monaco.editor.ITextModel): Promise<LspClient | null> {
  const uri = model.uri.toString();
  touch(uri);
  const owner = attached.get(uri);
  if (owner) return owner.client;
  const path = tabPaths.get(uri);
  const server = path && serverFor(path);
  const starting = root && server ? sessions.get(sessionKey(server, root)) : undefined;
  if (!starting) return null;
  await starting.client.ready;
  return attached.get(uri)?.client ?? null;
}

// ---- what the editor tells us ----------------------------------------------

/** The open tabs, after every change to them. */
export function setOpenTabs(next: {
  root: string | null;
  tabs: OpenTab[];
  activePath: string | null;
  enabled: boolean;
  onOpenFile: OpenFile;
}) {
  install();
  openFile = next.onOpenFile;
  const saved = tabs.filter(
    (before) => before.dirty && next.tabs.some((tab) => tab.path === before.path && !tab.dirty),
  );
  if (enabled && !next.enabled) {
    for (const session of [...sessions.values()]) dropSession(session);
    paused.clear();
  }
  enabled = next.enabled;
  root = next.root;
  setLabelRoot(root);
  tabs = next.tabs;
  tabPaths = new Map(tabs.map((tab) => [modelUri(root, tab.path), tab.path]));
  const before = active;
  active = next.activePath === null ? null : modelUri(root, next.activePath);
  for (const uri of tabPaths.keys()) peeked.delete(uri);
  for (const model of monaco.editor.getModels()) {
    const uri = model.uri.toString();
    if (model.uri.scheme === "file" && !tabPaths.has(uri) && !peeked.has(uri) && !model.isAttachedToEditor()) {
      model.dispose();
    }
  }
  for (const tab of saved) {
    const uri = modelUri(root, tab.path);
    attached.get(uri)?.client.save(uri);
  }
  if (active && active !== before) touch(active);
  sync();
}

/** Try again where a server could not start: the folder was trusted since, or
 *  what was missing may be installed now. */
export function retryUnavailable() {
  const failed = [...sessions.values()].filter(
    (session) => session.problem && (restarts.get(session.key) ?? 0) <= MAX_RESTARTS,
  );
  if (failed.length === 0) return;
  for (const session of failed) dropSession(session);
  sync();
}

/** Test seam: another process bridge, and nothing remembered. */
export function resetForTests(next?: LspTransport) {
  for (const session of [...sessions.values()]) dropSession(session);
  restarts.clear();
  paused.clear();
  peeked.clear();
  tabs = [];
  tabPaths.clear();
  root = active = null;
  setLabelRoot(null);
  transport = next;
}

// ---- places in other files -------------------------------------------------

/** Monaco can only show a place in a file it has a model for. Reads the file
 *  when it has none; false when Klide may not read it. */
async function ensureModel(folder: string, uri: monaco.Uri): Promise<boolean> {
  const known = monaco.editor.getModel(uri);
  if (known && !peeked.has(uri.toString())) return true;
  try {
    const text = await readWorkspaceTextFile(folder, uri.fsPath);
    const model = monaco.editor.getModel(uri);
    if (!model) {
      peeked.add(uri.toString());
      monaco.editor.createModel(text, detectLanguage(uri.fsPath), uri);
    } else if (peeked.has(uri.toString()) && model.getValue() !== text) {
      model.setValue(text);
    }
  } catch {
    return false;
  }
  for (const old of peeked) {
    if (peeked.size <= MAX_PEEKED) break;
    const model = monaco.editor.getModel(monaco.Uri.parse(old));
    if (model?.isAttachedToEditor()) continue;
    peeked.delete(old);
    model?.dispose();
  }
  return true;
}

async function showable(client: LspClient, places: Location[]): Promise<monaco.languages.Location[]> {
  const uris = [...new Set(places.map((place) => sameUri(place.uri)))].slice(0, MAX_PEEKED);
  const readable = new Set<string>();
  await Promise.all(
    uris.map(async (uri) => {
      if (await ensureModel(client.root, monaco.Uri.parse(uri))) readable.add(uri);
    }),
  );
  return places
    .filter((place) => readable.has(sameUri(place.uri)))
    .map((place) => ({ uri: monaco.Uri.parse(place.uri), range: fromRange(place.range) }));
}

/** Go to definition landed in another file: open it in a tab. */
async function openElsewhere(uri: monaco.Uri, at?: monaco.IRange | monaco.IPosition): Promise<boolean> {
  if (uri.scheme !== "file" || !openFile) return false;
  const position = !at
    ? undefined
    : "startLineNumber" in at
      ? { line: at.startLineNumber, column: at.startColumn }
      : { line: at.lineNumber, column: at.column };
  const folder = [root, ...[...sessions.values()].map((session) => session.client.root)].find((dir) => dir && inside(dir, uri.fsPath)) ?? root;
  if (!folder) return false;
  try {
    await openFile(uri.fsPath, position, folder);
    return true;
  } catch {
    return false;
  }
}

// ---- Monaco's providers ----------------------------------------------------

const WORKER_ADAPTERS = {
  completion: (worker: tsMode.Worker) => new tsMode.SuggestAdapter(worker),
  hover: (worker: tsMode.Worker) => new tsMode.QuickInfoAdapter(worker),
  signature: (worker: tsMode.Worker) => new tsMode.SignatureHelpAdapter(worker),
  definition: (worker: tsMode.Worker) => new tsMode.DefinitionAdapter(new tsMode.LibFiles(worker), worker),
  outline: (worker: tsMode.Worker) => new tsMode.OutlineAdapter(worker),
};

/** Monaco's own single-file TypeScript, for a document without a server. */
function workerAdapter<K extends keyof typeof WORKER_ADAPTERS>(name: K, model: monaco.editor.ITextModel) {
  const language = model.getLanguageId();
  if (language !== "typescript" && language !== "javascript") return null;
  const worker = async (...uris: monaco.Uri[]) => {
    const get = language === "typescript" ? tsMode.getTypeScriptWorker : tsMode.getJavaScriptWorker;
    return (await get())(...uris);
  };
  return WORKER_ADAPTERS[name](worker) as ReturnType<(typeof WORKER_ADAPTERS)[K]>;
}

/** Ask the server. A failed or timed-out question is no answer, not an error. */
async function ask<T>(client: LspClient, capability: string, method: string, params: unknown): Promise<T | null> {
  if (!client.capabilities[capability]) return null;
  return client.request<T | null>(method, params).catch(() => null);
}

const at = (model: monaco.editor.ITextModel, position: monaco.IPosition) => ({
  textDocument: { uri: model.uri.toString() },
  position: toPosition(position),
});

/** The protocol item behind a suggestion, for its details later. */
const originals = new WeakMap<monaco.languages.CompletionItem, { client: LspClient; item: CompletionItem }>();

let installed = false;

function install() {
  if (installed) return;
  installed = true;

  // The worker's providers go: they would answer beside the server's, from
  // one file, and be wrong. `workerAdapter` calls them where they still help.
  for (const defaults of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
    defaults.setModeConfiguration({ diagnostics: true, documentHighlights: true, onTypeFormattingEdits: true });
  }

  monaco.editor.onDidCreateModel((model) => {
    model.onDidChangeContent((event) => {
      const uri = model.uri.toString();
      touch(uri);
      attached.get(uri)?.client.change(
        uri,
        event.isFlush
          ? [{ text: model.getValue() }]
          : event.changes.map((change) => ({ range: toRange(change.range), text: change.text })),
      );
    });
    // The tab list usually arrives first, the model right after.
    if (tabPaths.has(model.uri.toString())) queueMicrotask(sync);
  });
  monaco.editor.onWillDisposeModel((model) => {
    detach(model.uri.toString());
    peeked.delete(model.uri.toString());
  });
  monaco.editor.onDidChangeMarkers(publishStatus);
  const watch = (editor: monaco.editor.ICodeEditor) => {
    const used = () => {
      const model = editor.getModel();
      if (model) touch(model.uri.toString());
    };
    editor.onDidFocusEditorText(used);
    editor.onDidChangeCursorPosition(used);
  };
  monaco.editor.getEditors().forEach(watch);
  monaco.editor.onDidCreateEditor(watch);
  monaco.editor.registerEditorOpener({
    openCodeEditor: (_source, uri, selection) => openElsewhere(uri, selection),
  });
  // Another app (or an agent) may have changed files meanwhile.
  window.addEventListener("focus", () => {
    retryUnavailable();
    for (const session of sessions.values()) session.client.pullSoon();
  });

  monaco.languages.registerCompletionItemProvider(LANGUAGES, {
    triggerCharacters: [".", '"', "'", "`", "/", "@", "<", ":"],
    async provideCompletionItems(model, position, context, token) {
      const client = await clientFor(model);
      if (!client) return workerAdapter("completion", model)?.provideCompletionItems(model, position, context, token);
      const typed = context.triggerCharacter;
      if (typed && !client.capabilities.completionProvider?.triggerCharacters?.includes(typed)) return null;
      const answer = await ask<CompletionList | CompletionItem[]>(client, "completionProvider", "textDocument/completion", {
        ...at(model, position),
        context: { triggerKind: context.triggerKind + 1, triggerCharacter: typed },
      });
      if (!answer || token.isCancellationRequested) return null;
      const word = model.getWordUntilPosition(position);
      const range = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: word.startColumn,
        endColumn: word.endColumn,
      };
      const list = Array.isArray(answer) ? { isIncomplete: false, items: answer } : answer;
      return {
        incomplete: list.isIncomplete,
        suggestions: list.items.map((item) => {
          const suggestion = fromCompletion(item, range);
          originals.set(suggestion, { client, item });
          return suggestion;
        }),
      };
    },
    async resolveCompletionItem(suggestion, token) {
      const original = originals.get(suggestion);
      if (!original) {
        const model = active && monaco.editor.getModel(monaco.Uri.parse(active));
        const adapter = model ? workerAdapter("completion", model) : null;
        return "uri" in suggestion && adapter ? adapter.resolveCompletionItem(suggestion, token) : suggestion;
      }
      if (!original.client.capabilities.completionProvider?.resolveProvider) return suggestion;
      const item = await original.client.request<CompletionItem>("completionItem/resolve", original.item).catch(() => null);
      if (!item) return suggestion;
      const { documentation, detail, additionalTextEdits } = fromCompletion(item, toMonacoRange(suggestion.range));
      return { ...suggestion, documentation, detail: detail ?? suggestion.detail, additionalTextEdits };
    },
  });

  monaco.languages.registerHoverProvider(LANGUAGES, {
    async provideHover(model, position, token) {
      const client = await clientFor(model);
      if (!client) return workerAdapter("hover", model)?.provideHover(model, position, token);
      const hover = fromHover(await ask<Hover>(client, "hoverProvider", "textDocument/hover", at(model, position)));
      if (hover) {
        answered.add(client);
        return hover;
      }
      const reading = attached.get(model.uri.toString())?.busy && !answered.has(client);
      if (!reading || model.isDisposed() || !model.getWordAtPosition(position)) return null;
      return { contents: [{ value: "Still reading the project. The first time can take a few minutes." }] };
    },
  });

  monaco.languages.registerSignatureHelpProvider(LANGUAGES, {
    signatureHelpTriggerCharacters: ["(", ",", "<"],
    signatureHelpRetriggerCharacters: [")"],
    async provideSignatureHelp(model, position, token, context) {
      const client = await clientFor(model);
      if (!client) {
        return workerAdapter("signature", model)?.provideSignatureHelp(model, position, token, context);
      }
      const help = fromSignatureHelp(
        await ask<SignatureHelp>(client, "signatureHelpProvider", "textDocument/signatureHelp", at(model, position)),
      );
      return help && { value: help, dispose() {} };
    },
  });

  /** Definition, type definition and implementation differ only in name. */
  const places = (capability: string, method: string) => async (model: monaco.editor.ITextModel, position: monaco.Position) => {
    const client = await clientFor(model);
    if (!client) return null;
    const answer = await ask<Location | (Location | LocationLink)[]>(client, capability, method, at(model, position));
    return showable(client, toLocations(answer));
  };
  const definition = places("definitionProvider", "textDocument/definition");
  monaco.languages.registerDefinitionProvider(LANGUAGES, {
    async provideDefinition(model, position, token) {
      if (await clientFor(model)) return definition(model, position);
      return workerAdapter("definition", model)?.provideDefinition(model, position, token);
    },
  });
  monaco.languages.registerTypeDefinitionProvider(LANGUAGES, {
    provideTypeDefinition: places("typeDefinitionProvider", "textDocument/typeDefinition"),
  });
  monaco.languages.registerImplementationProvider(LANGUAGES, {
    provideImplementation: places("implementationProvider", "textDocument/implementation"),
  });
  monaco.languages.registerReferenceProvider(LANGUAGES, {
    async provideReferences(model, position, context) {
      const client = await clientFor(model);
      if (!client) return null;
      const answer = await ask<Location[]>(client, "referencesProvider", "textDocument/references", {
        ...at(model, position),
        context: { includeDeclaration: context.includeDeclaration },
      });
      return showable(client, toLocations(answer));
    },
  });

  monaco.languages.registerDocumentSymbolProvider(LANGUAGES, {
    async provideDocumentSymbols(model, token) {
      const client = await clientFor(model);
      if (!client) return workerAdapter("outline", model)?.provideDocumentSymbols(model, token);
      const symbols = await ask<DocumentSymbol[]>(client, "documentSymbolProvider", "textDocument/documentSymbol", {
        textDocument: { uri: model.uri.toString() },
      });
      return symbols?.filter((symbol) => symbol.selectionRange).map(fromSymbol);
    },
  });

  monaco.languages.registerDocumentFormattingEditProvider(LANGUAGES, {
    async provideDocumentFormattingEdits(model, options) {
      const client = await clientFor(model);
      if (!client) return null;
      const edits = await ask<TextEdit[]>(client, "documentFormattingProvider", "textDocument/formatting", {
        textDocument: { uri: model.uri.toString() },
        options: { tabSize: options.tabSize, insertSpaces: options.insertSpaces },
      });
      return edits?.map(fromTextEdit);
    },
  });
}

function toMonacoRange(range: monaco.languages.CompletionItem["range"]): monaco.IRange {
  return "insert" in range ? range.insert : range;
}
