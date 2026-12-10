import { describe, expect, it } from "vitest";
import { buildSystemPrompt, isFrontierModel } from "./system-prompt";
import type { ProviderId } from "../../agent/types";

function prompt(provider: ProviderId, model = "mistral-test") {
  return buildSystemPrompt(null, false, [], "chat", false, "", undefined, model, provider);
}
describe("selected harness identity", () => {
  it("identifies a Hermes turn as Hermes rather than Kit", () => {
    const text = prompt("hermes");
    expect(text).toContain("You are Hermes");
    expect(text).not.toContain("You are Kit");
    expect(text).not.toContain("say you're Kit");
  });
  it("retains Kit for the native harness", () => {
    expect(prompt("mistral")).toContain("You are Kit");
  });
  it("uses the selected delegate rather than the model maker as its identity", () => {
    const text = prompt("codex", "claude-test");
    expect(text).toContain("You are Codex");
    expect(text).toContain("claude-test");
    expect(text).not.toContain("You are Kit");
  });
  it("describes the actual model behind an encoded Hermes choice", () => {
    const text = prompt("hermes", 'hermes-source:{"provider":"mistral","model":"mistral-test"}');
    expect(text).toContain("`mistral-test`");
    expect(text).not.toContain("hermes-source:");
  });
});

it("leaves the model's name to Rust on an Auto turn", () => {
  const text = prompt("auto", "auto");
  expect(text).toContain("`{{klide:routed-model}}`");
  expect(text).not.toContain("`auto`");
});

it("preserves Claude Code identity with a Nous Portal model selection", () => {
  const text = prompt("claude-code", 'harness-source:{"provider":"hermes-subscription:nous","model":"anthropic/claude-sonnet-test"}');
  expect(text).toContain("Claude Code");
  expect(text).toContain("anthropic/claude-sonnet-test");
  expect(text).not.toContain("harness-source:");
});

it("offers an approval-only Mission proposal in tool-capable workspace chat", () => {
  const withTools = buildSystemPrompt("/workspace", false, [], "chat", true, "");
  const withoutTools = buildSystemPrompt("/workspace", false, [], "chat", false, "");
  expect(withTools).toContain("Use plan_mission once");
  expect(withTools).toContain("The user approves before work begins");
  expect(withTools).not.toContain("locate code with grep");
  expect(withoutTools).not.toContain("plan_mission");
});

describe("project reference", () => {
  const rules = "# Project rules\nUse tabs.";
  const build = (provider: ProviderId, file: string) =>
    buildSystemPrompt("/workspace", false, [], "goal", true, rules, undefined, "m", provider, file);

  it("is not pasted again for a CLI that loads that file itself", () => {
    expect(build("claude-code", "CLAUDE.md")).not.toContain("<project_reference>");
    expect(build("codex", "AGENTS.md")).not.toContain("<project_reference>");
    expect(build("opencode", "CLAUDE.md")).not.toContain("<project_reference>");
  });
  it("does not claim the workspace has no CLAUDE.md when the CLI loads it", () => {
    expect(build("claude-code", "CLAUDE.md")).not.toContain("has no CLAUDE.md");
  });
  it("is still pasted when the CLI reads a different file, or for Kit", () => {
    expect(build("claude-code", "AGENTS.md")).toContain("Use tabs.");
    expect(build("codex", "CLAUDE.md")).toContain("Use tabs.");
    expect(build("mistral", "CLAUDE.md")).toContain("Use tabs.");
  });
});

describe("frontier prompt", () => {
  const work = (model: string, provider: ProviderId = "anthropic") =>
    buildSystemPrompt("/workspace", true, [], "goal", true, "", undefined, model, provider);

  it("recognises frontier model ids, including OpenRouter's vendor/model form", () => {
    for (const id of ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-4-5-20250929", "anthropic/claude-opus-4.6", "gpt-5.2", "openai/gpt-5", "gemini-3-pro"]) {
      expect(isFrontierModel(id), id).toBe(true);
    }
    for (const id of ["claude-sonnet-4-20250514", "claude-opus-4-1", "claude-3-5-haiku", "qwen2.5:7b", "lfm2.5", "gpt-4o", "mistral-medium", "{{klide:routed-model}}"]) {
      expect(isFrontierModel(id), id).toBe(false);
    }
  });
  it("drops the small-model patches but keeps tool facts and required approvals", () => {
    const lean = work("claude-opus-5-5");
    expect(lean).not.toContain("check this conversation for a successful write tool result");
    expect(lean).not.toContain("five reads or so");
    expect(lean).not.toMatch(/\bSTOP\b|\bONLY\b|\bCANNOT\b|Do NOT/);
    expect(lean).toContain("don't retry it");
    expect(lean).toContain("prior authorization");
    expect(lean).toContain("plan_mission");
    expect(lean).toContain("--viz-accent");
    expect(lean.length).toBeLessThan(work("qwen2.5:7b", "ollama").length * 0.75);
  });
  it("keeps the standard prompt for small models, Auto and Delegates", () => {
    expect(work("qwen2.5:7b", "ollama")).toContain("check this conversation for a successful write tool result");
    expect(work("auto", "auto")).toContain("check this conversation for a successful write tool result");
    expect(work("claude-opus-5-5", "claude-code")).not.toContain("Background observers: to watch CI");
  });
});
