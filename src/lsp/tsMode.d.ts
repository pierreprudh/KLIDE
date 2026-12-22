// Monaco ships this module without types. Only what `editor.ts` uses: the
// adapters Monaco itself registers for TypeScript, over its own web worker.
declare module "monaco-editor/languages/features/typescript/tsMode.js" {
  import type { languages, Uri } from "monaco-editor";

  export type Worker = (...uris: Uri[]) => Promise<unknown>;
  type Adapter<T> = new (worker: Worker) => T;

  /** The `lib.*.d.ts` texts, so a definition inside one can be shown. */
  export class LibFiles {
    constructor(worker: Worker);
  }
  export const SuggestAdapter: Adapter<Required<languages.CompletionItemProvider>>;
  export const QuickInfoAdapter: Adapter<languages.HoverProvider>;
  export const SignatureHelpAdapter: Adapter<languages.SignatureHelpProvider>;
  export const DefinitionAdapter: new (libFiles: LibFiles, worker: Worker) => languages.DefinitionProvider;
  export const OutlineAdapter: Adapter<languages.DocumentSymbolProvider>;
  export function getTypeScriptWorker(): Promise<Worker>;
  export function getJavaScriptWorker(): Promise<Worker>;
}

// Monaco's services take overrides once, before anything else uses them.
declare module "monaco-editor/editor/standalone/browser/standaloneServices.js" {
  export const StandaloneServices: { initialize(overrides: Record<string, unknown>): unknown };
}
