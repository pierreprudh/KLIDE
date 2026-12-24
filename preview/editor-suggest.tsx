// Throwaway page for the editor's suggest list, without launching Tauri.
//
// A narrow EditorArea (the width of a side-by-side editor) so the suggest
// widget is wider than the editor: it must overflow, not get clipped.
//
//   npm run dev  →  http://localhost:1420/preview/editor-suggest.html
//   ?hover — a hover card wider than the editor, with a panel beside it that
//            must not cover it (hover the last line); ?theme=vscode-dark
//   ?reading — a language server still reading the project: hovers say so,
//            until `dispatchEvent(new Event("read"))`
//   ?lang=markdown — prose: no suggestions while typing
import ReactDOM from "react-dom/client";
import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/monaspace-neon/400.css";
import "../src/styles/tokens.css";
import * as monaco from "monaco-editor";
import { resetForTests } from "../src/lsp/editor";
import type { LspTransport } from "../src/lsp/client";
import { EditorArea } from "../src/components/EditorArea";

const params = new URLSearchParams(location.search);
const theme = params.get("theme") ?? "klide-light";
document.documentElement.dataset.theme = theme;
const lang = params.get("lang") ?? "typescript";
const code = lang === "markdown" ? "# Notes\n\nlocalStorage TypeScript tauriEvents\n\n" : "const localStorageKey = 1;\nconst localValue = 2;\n\n";

const path = lang === "markdown" ? "/p/notes.md" : "/p/keys.ts";
const hover = params.has("hover");
if (hover) {
  monaco.languages.registerHoverProvider("typescript", {
    provideHover: () => ({
      contents: [{ value: "```typescript\nfunction lensItemsForPrompt(snapshot: ProjectContextSnapshot | null | undefined, input: string, mode: ProjectContextMode): ProjectContextItem[]\n```" }],
    }),
  });
}

if (params.has("reading")) {
  let read = false;
  let tell: (message: unknown) => void = () => {};
  const progress = (kind: string) => tell({ method: "$/progress", params: { token: "index", value: { kind } } });
  const transport: LspTransport = {
    start: async (_server, _root, _path, onEvent) => {
      tell = (message) => onEvent({ type: "message", body: JSON.stringify(message) });
      return { status: "started", id: 1, projectDir: "/p", processId: 1, initializationOptions: {} } as never;
    },
    send: async (_id, messages) => {
      for (const { id, method } of messages.map((body) => JSON.parse(body))) {
        if (method === "initialized") progress("begin");
        if (id === undefined || !method) continue;
        const result = method === "initialize" ? { capabilities: { hoverProvider: true } }
          : method === "textDocument/hover" && read ? { contents: { kind: "markdown", value: "```typescript\nconst localValue: 2\n```" } } : null;
        setTimeout(() => tell({ id, result }));
      }
    },
    stop: async () => {},
  };
  resetForTests(transport);
  window.addEventListener("read", () => { read = true; progress("end"); });
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <div style={{ display: "flex", height: "100vh", background: "var(--bg)" }}>
    <div style={{ width: 380, background: "var(--bg-elevated)" }} />
    <div className="klide-workbench-pane" style={{ flex: "none", width: 420 }}>
      <EditorArea path={path} tabs={[{ path, code, dirty: false }]} workspaceRoot="/p" onOpenFile={() => {}} code={code} onChange={() => {}} language={lang} hasFile theme={theme as never} fontSize={13} lineNumbers wordWrap={false} minimap={false} />
    </div>
    {hover && <div className="klide-workbench-pane" style={{ flex: "none", width: 372, marginLeft: 8, padding: 16, color: "var(--fg-dim)" }}>The panel beside the editor</div>}
  </div>
);
