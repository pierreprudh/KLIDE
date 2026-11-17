// The Welcome card's one decision: is any way in already there? Pure, so the
// probe stays thin and the rule stays written down — a key, a logged-in CLI,
// a live local server or a self-hosted endpoint all count, and only the
// absence of every one of them shows the card.

import { describe, expect, it } from "vitest";
import { modelSetupNeeded } from "./WelcomeSetup";

describe("modelSetupNeeded", () => {
  it("shows the card only when nothing is usable", () => {
    expect(
      modelSetupNeeded({ anyKey: false, anyConnectedDelegate: false, anyLocalServer: false, customCount: 0 }),
    ).toBe(true);
  });

  it("hides it behind any one way in", () => {
    expect(modelSetupNeeded({ anyKey: true, anyConnectedDelegate: false, anyLocalServer: false, customCount: 0 })).toBe(false);
    expect(modelSetupNeeded({ anyKey: false, anyConnectedDelegate: true, anyLocalServer: false, customCount: 0 })).toBe(false);
    expect(modelSetupNeeded({ anyKey: false, anyConnectedDelegate: false, anyLocalServer: true, customCount: 0 })).toBe(false);
    expect(modelSetupNeeded({ anyKey: false, anyConnectedDelegate: false, anyLocalServer: false, customCount: 2 })).toBe(false);
  });

  it("never counts an installed-but-signed-out CLI as a way in", () => {
    // The probe says `installed && connected`; a CLI that is there but not
    // logged in is exactly the state the card's first path fixes.
    expect(modelSetupNeeded({ anyKey: false, anyConnectedDelegate: false, anyLocalServer: false, customCount: 0 })).toBe(true);
  });
});
