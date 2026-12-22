// Protocol shapes → Monaco shapes. Pure: Monaco is imported for its types
// only, so its enums appear here as the numbers they are.
//
// The two disagree on counting: the protocol's lines and characters start at
// 0, Monaco's lines and columns at 1. Both count UTF-16 units.

import type { IMarkdownString, IPosition, IRange, languages } from "monaco-editor";
import type {
  CompletionItem,
  Diagnostic,
  DocumentSymbol,
  Hover,
  Location,
  LocationLink,
  MarkedString,
  MarkupContent,
  Position,
  Range,
  SignatureHelp,
  TextEdit,
} from "./protocol";

export function toPosition(position: IPosition): Position {
  return { line: position.lineNumber - 1, character: position.column - 1 };
}

export function toRange(range: IRange): Range {
  return {
    start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
    end: { line: range.endLineNumber - 1, character: range.endColumn - 1 },
  };
}

export function fromRange(range: Range): IRange {
  return {
    startLineNumber: range.start.line + 1,
    startColumn: range.start.character + 1,
    endLineNumber: range.end.line + 1,
    endColumn: range.end.character + 1,
  };
}

/** MarkerSeverity: Hint 1, Info 2, Warning 4, Error 8. */
const SEVERITY = { 1: 8, 2: 4, 3: 2, 4: 1 } as const;

export function fromDiagnostic(diagnostic: Diagnostic) {
  return {
    ...fromRange(diagnostic.range),
    severity: SEVERITY[diagnostic.severity ?? 1] as number,
    message: diagnostic.message,
    source: diagnostic.source,
    code: diagnostic.code === undefined ? undefined : String(diagnostic.code),
    // Unnecessary 1 and Deprecated 2 are the same numbers on both sides.
    tags: diagnostic.tags,
  };
}

/** TypeScript describes an imported name as `(alias) …` and adds the `import`
 *  line you can already see at the top of the file. What it is, is enough.
 *  A signature is the opening block, or any block marked `(alias)`; other
 *  blocks are documentation examples and stay as written. */
export function withoutImportNotes(text: string): string {
  const signature = (code: string) =>
    code.startsWith("(alias) ")
      ? code.slice("(alias) ".length).replace(/\nimport [^\n]+$/, "")
      : code.replace(/(.)\nimport [\w$]+$/, "$1");
  if (!text.includes("```")) return signature(text);
  return text.replace(/(```[^\n`]*\n)([\s\S]*?)\n```/g, (block, fence: string, code: string, at: number) =>
    at === 0 || code.startsWith("(alias) ") ? `${fence}${signature(code)}\n\`\`\`` : block,
  );
}

function fromMarked(content: MarkupContent | MarkedString): IMarkdownString {
  if (typeof content === "string") return { value: content };
  if ("language" in content) return { value: `\`\`\`${content.language}\n${withoutImportNotes(content.value)}\n\`\`\`` };
  // Plain text shown as Markdown would lose its line breaks and grow bullets.
  return { value: content.kind === "markdown" ? withoutImportNotes(content.value) : `\`\`\`text\n${content.value}\n\`\`\`` };
}

export function fromHover(hover: Hover | null): languages.Hover | null {
  if (!hover) return null;
  const contents = (Array.isArray(hover.contents) ? hover.contents : [hover.contents])
    .map(fromMarked)
    .filter((content) => content.value.trim() !== "");
  if (contents.length === 0) return null;
  return { contents, range: hover.range && fromRange(hover.range) };
}

const documentation = (value: string | MarkupContent | undefined) => (value === undefined ? undefined : fromMarked(value));

/** CompletionItemKind, by the protocol's number (1 Text … 25 TypeParameter). */
const COMPLETION_KIND = [18, 18, 0, 1, 2, 3, 4, 5, 7, 8, 9, 12, 13, 15, 17, 28, 19, 20, 21, 23, 16, 14, 6, 10, 11, 24];

export function fromTextEdit(edit: TextEdit): languages.TextEdit {
  return { range: fromRange(edit.range), text: edit.newText };
}

/** A function's row says what it returns; its whole signature opens the
 *  details, where there is room to read it. */
function described(item: CompletionItem): Pick<languages.CompletionItem, "detail" | "documentation"> {
  const detail = item.detail && withoutImportNotes(item.detail);
  const about = documentation(item.documentation);
  const returns = detail && !detail.includes("\n") && /^(?:function |\(method\) )?[\w$.<>, ]+\(.*\): (.+)$/.exec(detail)?.[1];
  if (!returns) return { detail, documentation: about };
  const text = typeof about === "string" ? about : (about?.value ?? "");
  return { detail: returns, documentation: { value: `\`\`\`typescript\n${detail}\n\`\`\`\n${text}` } };
}

/** `word` is what the suggestion replaces when the server doesn't say. */
export function fromCompletion(item: CompletionItem, word: IRange): languages.CompletionItem {
  const edit = item.textEdit;
  return {
    label: item.labelDetails ? { label: item.label, ...item.labelDetails } : item.label,
    kind: COMPLETION_KIND[item.kind ?? 1] ?? 18,
    tags: item.tags as languages.CompletionItemTag[] | undefined,
    ...described(item),
    preselect: item.preselect,
    sortText: item.sortText,
    filterText: item.filterText,
    insertText: edit?.newText ?? item.insertText ?? item.label,
    insertTextRules: item.insertTextFormat === 2 ? 4 /* InsertAsSnippet */ : undefined,
    range: !edit
      ? word
      : "range" in edit
        ? fromRange(edit.range)
        : { insert: fromRange(edit.insert), replace: fromRange(edit.replace) },
    additionalTextEdits: item.additionalTextEdits?.map(fromTextEdit),
    commitCharacters: item.commitCharacters,
  };
}

export function fromSignatureHelp(help: SignatureHelp | null): languages.SignatureHelp | null {
  if (!help || help.signatures.length === 0) return null;
  return {
    activeSignature: help.activeSignature ?? 0,
    activeParameter: help.activeParameter ?? 0,
    signatures: help.signatures.map((signature) => ({
      label: signature.label,
      documentation: documentation(signature.documentation),
      activeParameter: signature.activeParameter,
      parameters: (signature.parameters ?? []).map((parameter) => ({
        label: parameter.label,
        documentation: documentation(parameter.documentation),
      })),
    })),
  };
}

/** Every shape a "where is it" answer comes in, as one. */
export function toLocations(answer: Location | (Location | LocationLink)[] | null): Location[] {
  if (!answer) return [];
  return (Array.isArray(answer) ? answer : [answer]).map((place) =>
    "targetUri" in place ? { uri: place.targetUri, range: place.targetSelectionRange } : place,
  );
}

export function fromSymbol(symbol: DocumentSymbol): languages.DocumentSymbol {
  return {
    name: symbol.name,
    detail: symbol.detail ?? "",
    kind: symbol.kind - 1,
    tags: [],
    range: fromRange(symbol.range),
    selectionRange: fromRange(symbol.selectionRange),
    children: symbol.children?.map(fromSymbol),
  };
}
