import { describe, expect, it, vi } from "vitest";
import type { ProviderMenuGroup } from "../agent/providerMenu";
import { providerMenuOptions } from "./providerMenuViews";

const groups = [{
  key: "subscription", label: "Subscription", dimmed: false,
  rows: [
    { id: "claude-code", name: "Claude Code", block: null, dimmed: false },
    { id: "codex", name: "Codex", block: { kind: "signedOut" }, dimmed: true },
    { id: "vibe", name: "Vibe", block: { kind: "notInstalled", installable: false }, dimmed: true },
    { id: "mistral", name: "Mistral", block: { kind: "needsKey" }, dimmed: true },
  ],
}] as unknown as ProviderMenuGroup[];

describe("provider menu options", () => {
  it("a blocked row with no way out can't be picked, and says why", () => {
    const options = providerMenuOptions(groups, { openKeySettings: vi.fn() });
    const row = (id: string) => options.find((o) => o.value === id)!;
    expect(row("claude-code").disabled).toBeUndefined();
    for (const id of ["codex", "vibe"]) {
      expect(row(id).disabled).toBe(true);
      expect(row(id).title).toBeTruthy();
    }
    expect(row("mistral").disabled).toBeUndefined();
    expect(row("mistral").resolve).toBeDefined();
  });
});
