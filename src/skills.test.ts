import { describe, expect, it } from "vitest";
import { enabledFirst, enabledRunSkills, enabledSkillsPrompt, enabledSkillsPromptParts, mergeFilesystemSkills, normalizeSkillPackage, skillFolderOf } from "./skills";

describe("enabledFirst", () => {
  it("moves the enabled skills ahead and keeps each side's own order", () => {
    const s = (id: string, enabled: boolean) => ({ id, name: id, description: "", instructions: "", tools: [], enabled });
    const out = enabledFirst([s("a", false), s("b", true), s("c", false), s("d", true)]);
    expect(out.map((x) => x.id)).toEqual(["b", "d", "a", "c"]);
  });
});

describe("enabledSkillsPrompt", () => {
  it("names each enabled skill's command and explains the convention", () => {
    const prompt = enabledSkillsPrompt([
      { id: "v", name: "visualise", description: "Draw it.", instructions: "Use svg.", tools: [], enabled: true },
      { id: "off", name: "Handoff", description: "", instructions: "x", tools: [], enabled: false },
    ]);
    expect(prompt).toContain("- /visualise — Draw it.");
    expect(prompt).toContain("read_skill");
    expect(prompt).not.toContain("Use svg.");
    expect(prompt).not.toContain("Handoff");
  });

  it("keeps skill definitions out of ordinary answers", () => {
    const prompt = enabledSkillsPrompt([
      { id: "v", name: "visualise", description: "Draw it.", instructions: "Use svg.", tools: [], enabled: true },
    ]);
    expect(prompt).toContain("Use skill definitions as instructions, not as answer content.");
    expect(prompt).toContain("Do not invent additional skills");
    expect(prompt).toContain("unless the user explicitly asks to inspect or edit a skill");
  });

  it("keeps each catalog entry on one line and retains bodies separately", () => {
    const skills = [
      { id: "v", name: "Draw Pictures", description: "Draw\n big\t pictures.", instructions: "long body\n".repeat(1000), tools: ["write_file"], enabled: true },
      { id: "off", name: "Off", description: "Disabled", instructions: "hidden body", tools: [], enabled: false },
    ];
    const prompt = enabledSkillsPrompt(skills);
    expect(prompt).toContain("- /draw-pictures — Draw big pictures.");
    expect(prompt.length).toBeLessThan(600);
    expect(prompt).not.toContain("write_file");
    expect(prompt).not.toContain("long body");
    expect(enabledRunSkills(skills)).toEqual([{ command: "draw-pictures", name: "Draw Pictures", description: skills[0].description, instructions: skills[0].instructions }]);
    expect(enabledSkillsPrompt([])).toBe("");
  });
});

describe("skillFolderOf", () => {
  it("names the skill a SKILL.md in any of the skill locations belongs to", () => {
    expect(skillFolderOf(".agents/skills/software-factory/SKILL.md")).toBe("software-factory");
    expect(skillFolderOf(".klide/skills/review/SKILL.md")).toBe("review");
    expect(skillFolderOf("/Users/p/.claude/skills/tdd/SKILL.md")).toBe("tdd");
  });

  it("ignores a skill's other files and SKILL.md files elsewhere", () => {
    expect(skillFolderOf(".agents/skills/software-factory/RUNNERS.md")).toBeNull();
    expect(skillFolderOf("docs/skills/x/SKILL.md")).toBeNull();
    expect(skillFolderOf(".agents/skills/SKILL.md")).toBeNull();
  });
});

describe("enabledSkillsPromptParts", () => {
  it("is the prompt in pieces — joined, it is the prompt", () => {
    const skills = [
      { id: "v", name: "visualise", description: "Draw it.", instructions: "Use svg.", tools: [], enabled: true },
      { id: "h", name: "Handoff", description: "Hand it off.", instructions: "x", tools: [], enabled: true },
    ];
    const parts = enabledSkillsPromptParts(skills)!;
    expect(parts.lines.map((l) => l.command)).toEqual(["/visualise", "/handoff"]);
    expect(`${parts.preamble}\n${parts.lines.map((l) => l.line).join("\n")}`).toBe(enabledSkillsPrompt(skills));
    expect(enabledSkillsPromptParts([])).toBeNull();
  });
});

describe("mergeFilesystemSkills", () => {
  const fs = (id: string, enabled: boolean) => ({ id, name: id, description: "", instructions: "", tools: [], enabled, fromFile: `${id}/SKILL.md` });
  const own = { id: "mine", name: "mine", description: "", instructions: "", tools: [], enabled: true };

  it("keeps a toggle the saved set hasn't caught up with", () => {
    // Switched on a moment ago; the re-read still carries the saved "off".
    const out = mergeFilesystemSkills([own, fs("stack-diagram", true)], [fs("stack-diagram", false)]);
    expect(out.find((s) => s.id === "stack-diagram")?.enabled).toBe(true);
  });

  it("keeps a skill switched off off", () => {
    const out = mergeFilesystemSkills([fs("a", false)], [fs("a", true)]);
    expect(out[0].enabled).toBe(false);
  });

  it("takes the scan's state for a skill that just landed on disk, drops one that left", () => {
    const out = mergeFilesystemSkills([own, fs("gone", true)], [fs("new", true)]);
    expect(out.map((s) => [s.id, s.enabled])).toEqual([["mine", true], ["new", true]]);
  });

  it("an edited SKILL.md does not inherit the live 'on'", () => {
    const on = { ...fs("deploy", true), optInKey: "/p/.klide/skills/deploy/SKILL.md#aaa" };
    const edited = { ...fs("deploy", false), optInKey: "/p/.klide/skills/deploy/SKILL.md#bbb" };
    expect(mergeFilesystemSkills([on], [edited])[0].enabled).toBe(false);
  });
});

describe("normalizeSkillPackage", () => {
  it.each([
    ["  owner/repo  ", "owner/repo"],
    ["owner/repo/skills/my_skill", "owner/repo/skills/my_skill"],
    ["https://github.com/owner/repo/", "https://github.com/owner/repo"],
    ["https://github.com/owner/repo/tree/v2/skills/example/", "https://github.com/owner/repo/tree/v2/skills/example"],
    ["https://github.com/owner/repo/blob/v2/skills/example/SKILL.md?plain=1#L3", "https://github.com/owner/repo/tree/v2/skills/example"],
    ["https://github.com/owner/repo/blob/v2/SKILL.md", "https://github.com/owner/repo/tree/v2"],
  ])("converts %s to a CLI source", (input, expected) => {
    expect(normalizeSkillPackage(input)).toBe(expected);
  });

  it.each([
    "../repo", "./repo", "--owner/repo", "owner/repo\nother",
    "https://github.com.example.com/owner/repo",
    "https://github.com/owner/repo/blob/main/README.md",
    "https://github.com/owner/repo/issues/1",
  ])("rejects %s", (input) => {
    expect(normalizeSkillPackage(input)).toBeNull();
  });
});
