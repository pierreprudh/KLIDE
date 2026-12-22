import { describe, expect, it } from "vitest";
import { fromCompletion, fromDiagnostic, fromHover, fromSignatureHelp, fromSymbol, toLocations, toRange } from "./convert";

const range = { start: { line: 0, character: 4 }, end: { line: 1, character: 0 } };
const shown = { startLineNumber: 1, startColumn: 5, endLineNumber: 2, endColumn: 1 };
const word = { startLineNumber: 9, startColumn: 9, endLineNumber: 9, endColumn: 9 };

describe("protocol to Monaco", () => {
  it("counts lines and columns from one, and back", () => {
    expect(fromDiagnostic({ range, message: "m", severity: 2, code: 2322 })).toMatchObject({ ...shown, severity: 4, code: "2322" });
    expect(toRange(shown)).toEqual(range);
  });

  it("treats a missing severity as an error", () => {
    expect(fromDiagnostic({ range, message: "m" }).severity).toBe(8);
  });

  it("reads every shape of hover and drops an empty one", () => {
    expect(fromHover({ contents: "**a**" })?.contents).toEqual([{ value: "**a**" }]);
    expect(fromHover({ contents: [{ language: "ts", value: "x" }] })?.contents).toEqual([{ value: "```ts\nx\n```" }]);
    expect(fromHover({ contents: { kind: "markdown", value: " " } })).toBeNull();
    expect(fromHover(null)).toBeNull();
  });

  it("puts what a function returns on its row, and its signature in the details", () => {
    const word = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 3 };
    const item = fromCompletion({ label: "add", detail: "(alias) function add(a: number): Promise<number>\nimport add" }, word);
    expect(item.detail).toBe("Promise<number>");
    expect(item.documentation).toMatchObject({ value: expect.stringContaining("function add(a: number): Promise<number>") });
    // TypeScript 5 leaves the word "function" out.
    expect(fromCompletion({ label: "add", detail: "add(a: number): string" }, word).detail).toBe("string");
    expect(fromCompletion({ label: "f", detail: "const f: (a: number) => (b: number): string" }, word).detail).toContain("const f");
    expect(fromCompletion({ label: "n", detail: "const n: number" }, word).detail).toBe("const n: number");
  });

  it("drops the note that a name was imported, never the only line", () => {
    const shown = (value: string) => fromHover({ contents: { kind: "markdown", value } })?.contents[0].value;
    expect(shown("```typescript\n(alias) add(a: number): number\nimport add\n```")).toBe("```typescript\nadd(a: number): number\n```");
    expect(shown("```typescript\nimport add\n```")).toBe("```typescript\nimport add\n```");
    const example = "```typescript\nadd(a: number): number\n```\nLike so:\n```ts\n// first\nimport add\n```";
    expect(shown(example)).toBe(example);
    expect(shown(example.replace("add(a", "(alias) add(a"))).toBe(example);
    expect(shown("```typescript\nclass Sum\nimport Sum\n```")).toBe("```typescript\nclass Sum\n```");
    const two = "```ts\n(alias) add(): void\nimport add\n```";
    expect(shown(`${two}\nor\n${two}`)).toBe("```ts\nadd(): void\n```\nor\n```ts\nadd(): void\n```");
    expect(shown("Two forms:\n```ts\n(alias) add(): void\nimport add\n```")).toBe("Two forms:\n```ts\nadd(): void\n```");
  });

  it("replaces what the server says, else the word at the cursor", () => {
    expect(fromCompletion({ label: "a", kind: 3 }, word)).toMatchObject({ insertText: "a", range: word, kind: 1 });
    expect(fromCompletion({ label: "a", textEdit: { range, newText: "b" } }, word)).toMatchObject({ insertText: "b", range: shown });
    expect(
      fromCompletion({ label: "a", textEdit: { newText: "b", insert: range, replace: range }, insertTextFormat: 2 }, word),
    ).toMatchObject({ insertTextRules: 4, range: { insert: shown, replace: shown } });
  });

  it("finds places in locations, links and nothing", () => {
    expect(toLocations(null)).toEqual([]);
    expect(toLocations({ uri: "u", range })).toEqual([{ uri: "u", range }]);
    expect(toLocations([{ targetUri: "u", targetSelectionRange: range }])).toEqual([{ uri: "u", range }]);
  });

  it("keeps nested symbols and drops empty signature help", () => {
    const symbol = { name: "a", kind: 5, range, selectionRange: range };
    expect(fromSymbol({ ...symbol, children: [symbol] })).toMatchObject({ kind: 4, children: [{ name: "a" }] });
    expect(fromSignatureHelp({ signatures: [] })).toBeNull();
  });
});
