import { describe, expect, it } from "vitest";
import { modelBlocker } from "./modelBlocker";

const base = { name: "X", model: "", ollamaChecked: true, missingClis: new Set<string>(), keyless: new Set<string>() };

describe("modelBlocker", () => {
  it("waits for Ollama's answer before saying it has no model", () => {
    expect(modelBlocker({ ...base, provider: "ollama", ollamaChecked: false })).toBeNull();
    expect(modelBlocker({ ...base, provider: "ollama" })).toBe("X has no model ready.");
    expect(modelBlocker({ ...base, provider: "ollama", model: "qwen3" })).toBeNull();
  });

  it("names a missing CLI and a missing key, each only for its own provider", () => {
    const facts = { ...base, missingClis: new Set(["codex"]), keyless: new Set(["openrouter"]) };
    expect(modelBlocker({ ...facts, provider: "codex" })).toBe("X is not installed.");
    expect(modelBlocker({ ...facts, provider: "openrouter" })).toBe("X needs an API key.");
    expect(modelBlocker({ ...facts, provider: "claude-code" })).toBeNull();
    expect(modelBlocker({ ...facts, provider: "anthropic" })).toBeNull();
  });
});
