import { expect, it } from "vitest";
import { codingAgentMark } from "./agentMark";

it("identifies Kit and native coding agents independently of model", () => {
  expect(codingAgentMark("kit").node.type).toBe(codingAgentMark("openrouter").node.type);
  expect(codingAgentMark("openrouter").label).toBe("Kit");
  expect(codingAgentMark("codex").label).toBe("Codex");
  expect(codingAgentMark("claude-code").label).toBe("Claude Code");
  expect(codingAgentMark(null).label).toBe("Klide agent");
});
