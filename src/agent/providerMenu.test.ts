import { describe, expect, it } from "vitest";
import { providerMenu, type ProviderMenuFacts } from "./providerMenu";

const facts = (over: Partial<ProviderMenuFacts> = {}): ProviderMenuFacts => ({
  custom: [],
  customCli: [],
  llamaSetupMode: "klide",
  keyless: new Set(),
  missingClis: new Set(),
  installableClis: new Set(),
  signedOutClis: new Set(),
  ...over,
});

const rows = (groups: ReturnType<typeof providerMenu>) => groups.flatMap((g) => g.rows);
const row = (groups: ReturnType<typeof providerMenu>, id: string) => rows(groups).find((r) => r.id === id);

describe("provider menu", () => {
  it("a side question offers no CLI rows", () => {
    expect(row(providerMenu("panel", facts()), "claude-code")).toBeDefined();
    expect(row(providerMenu("sideQuestion", facts()), "claude-code")).toBeUndefined();
  });

  it("a missing CLI sinks to the bottom of its group, dimmed", () => {
    const groups = providerMenu("panel", facts({ missingClis: new Set(["claude-code"]), installableClis: new Set(["claude-code"]) }));
    const subscription = groups.find((g) => g.key === "subscription")!;
    expect(subscription.rows[subscription.rows.length - 1]).toMatchObject({ id: "claude-code", dimmed: true, block: { kind: "notInstalled", installable: true } });
  });

  it("a signed-out CLI stays bright where the menu offers its login, dimmed where it does not", () => {
    const signedOut = facts({ signedOutClis: new Set(["codex"]) });
    expect(row(providerMenu("panel", signedOut), "codex")).toMatchObject({ dimmed: false, block: { kind: "signedOut" } });
    expect(row(providerMenu("schedule", signedOut), "codex")).toMatchObject({ dimmed: true });
    // Tidy up is watched but offers no login from its menu, so the row quiets.
    expect(row(providerMenu("tidy", signedOut), "codex")).toMatchObject({ dimmed: true });
  });

  it("a hosted provider without a key reads as needing one; self-hosted endpoints never do", () => {
    const groups = providerMenu("panel", facts({ keyless: new Set(["anthropic", "custom:box"]), custom: [{ id: "custom:box", label: "Box" }] }));
    expect(row(groups, "anthropic")).toMatchObject({ dimmed: true, block: { kind: "needsKey" } });
    expect(row(groups, "custom:box")).toMatchObject({ dimmed: false, block: null });
  });
});
