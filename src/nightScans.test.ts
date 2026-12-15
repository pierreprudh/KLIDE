import { expect, it } from "vitest";
import type { Schedule } from "./agent/schedules";
import { isProjectScan, nextNight, scanAreas, scanDraft } from "./nightScans";

it("scopes architecture by recent work, decisions and deletion cost", () => {
  const { text } = scanDraft(["architecture"], " ");
  for (const part of ["get_git_log", "GLOSSARY.md", "docs/adr/", "deletion test", "locality", "interface", "before/after", "Strong", "top recommendation", "read-only"]) {
    expect(text).toContain(part);
  }
  expect(text).not.toContain("startup and frequently used paths");
});

it("respects a named focus and includes only the selected areas in stable order", () => {
  const { text } = scanDraft(["performance", "security", "security"], "  Editor startup  ");
  expect(text).toContain("Night shift scan · Security, Performance");
  expect(text).toContain('"Editor startup"');
  expect(text).not.toContain("get_git_log");
  expect(text).not.toContain("deletion test");
  expect(text).toContain("Never invent timings");
  expect(text).toContain("Never access secrets");
  expect(scanDraft(scanAreas.map(a => a.id), "").name).toBe("Full codebase scan");
  expect(() => scanDraft([], "")).toThrow();
});

it("finds renamed local and remote scans only for the originating project", () => {
  const row = { ...scanDraft(["quality"], ""), name: "Fridays", mode: "plan", workspaceRoot: "/project" } as Schedule;
  expect(isProjectScan(row, "/project")).toBe(true);
  expect(isProjectScan({ ...row, sourceRoot: "/other" }, "/project")).toBe(false);
  expect(isProjectScan({ ...row, sourceRoot: "/other" }, "/other")).toBe(true);
  expect(isProjectScan({ ...row, text: "Check the build" }, "/project")).toBe(false);
});

it("picks the next 2am in local time, including after midnight and at year end", () => {
  expect(nextNight(new Date(2026, 11, 31, 1, 0))).toEqual(new Date(2026, 11, 31, 2));
  expect(nextNight(new Date(2026, 11, 31, 2, 0))).toEqual(new Date(2027, 0, 1, 2));
});

it("leaves a converted Work schedule in Scheduled only", () => {
  const row = { ...scanDraft(["ux"], ""), mode: "goal", workspaceRoot: "/project" } as Schedule;
  expect(isProjectScan(row, "/project")).toBe(false);
});
