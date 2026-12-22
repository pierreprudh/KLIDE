// The slice of the Language Server Protocol Klide speaks.
// https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/

export type Position = { line: number; character: number };
export type Range = { start: Position; end: Position };
export type Location = { uri: string; range: Range };
export type LocationLink = { targetUri: string; targetSelectionRange: Range };
export type TextEdit = { range: Range; newText: string };
export type MarkupContent = { kind: "plaintext" | "markdown"; value: string };
export type MarkedString = string | { language: string; value: string };

export type Diagnostic = {
  range: Range;
  severity?: 1 | 2 | 3 | 4;
  code?: string | number;
  source?: string;
  message: string;
  tags?: number[];
};

export type Hover = { contents: MarkupContent | MarkedString | MarkedString[]; range?: Range };

export type CompletionItem = {
  label: string;
  labelDetails?: { detail?: string; description?: string };
  kind?: number;
  tags?: number[];
  detail?: string;
  documentation?: string | MarkupContent;
  preselect?: boolean;
  sortText?: string;
  filterText?: string;
  insertText?: string;
  insertTextFormat?: 1 | 2;
  textEdit?: TextEdit | { newText: string; insert: Range; replace: Range };
  additionalTextEdits?: TextEdit[];
  commitCharacters?: string[];
  data?: unknown;
};

export type CompletionList = { isIncomplete: boolean; items: CompletionItem[] };

export type SignatureHelp = {
  signatures: {
    label: string;
    documentation?: string | MarkupContent;
    parameters?: { label: string | [number, number]; documentation?: string | MarkupContent }[];
    activeParameter?: number;
  }[];
  activeSignature?: number;
  activeParameter?: number;
};

export type DocumentSymbol = {
  name: string;
  detail?: string;
  kind: number;
  range: Range;
  selectionRange: Range;
  children?: DocumentSymbol[];
};

export type ServerCapabilities = {
  completionProvider?: { triggerCharacters?: string[]; resolveProvider?: boolean };
  signatureHelpProvider?: { triggerCharacters?: string[]; retriggerCharacters?: string[] };
  diagnosticProvider?: { identifier?: string };
  [capability: string]: unknown;
};
