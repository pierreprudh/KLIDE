import { afterEach, describe, expect, it, vi } from "vitest";

type Theme = "light" | "dark";

// Mocked Tauri surface: `flags.tauri` toggles isTauri(), `native.theme` is
// what the window's native theme() resolves with, and `native.listeners` are
// the onThemeChanged handlers the module under test registered.
const flags = { tauri: true };
const native = { theme: null as Theme | null, listeners: new Set<(e: { payload: Theme }) => void>() };

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => flags.tauri }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    theme: () => Promise.resolve(native.theme),
    onThemeChanged: (handler: (e: { payload: Theme }) => void) => {
      native.listeners.add(handler);
      return Promise.resolve(() => {
        native.listeners.delete(handler);
      });
    },
  }),
}));

function stubMedia(dark: boolean) {
  const listeners = new Set<() => void>();
  const mq = {
    matches: dark,
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
  };
  vi.stubGlobal("window", { matchMedia: () => mq });
  return {
    setDark(v: boolean) {
      mq.matches = v;
      listeners.forEach((cb) => cb());
    },
  };
}

async function load() {
  vi.resetModules();
  return import("./systemTheme");
}

afterEach(() => {
  vi.unstubAllGlobals();
  flags.tauri = true;
  native.theme = null;
  native.listeners.clear();
});

describe("systemTheme", () => {
  it("follows the media query in a plain browser", async () => {
    flags.tauri = false;
    const media = stubMedia(false);
    const mod = await load();
    expect(mod.systemTheme()).toBe("light");
    const seen: Theme[] = [];
    const unsub = mod.onSystemThemeChange((t) => seen.push(t));
    media.setDark(true);
    expect(seen).toEqual(["dark"]);
    unsub();
    media.setDark(false);
    expect(seen).toEqual(["dark"]);
  });

  it("lets the native window theme win over a stale media query (macOS sunset switch)", async () => {
    flags.tauri = true;
    native.theme = "dark"; // NSAppearance says dark…
    stubMedia(false); // …but WKWebView's prefers-color-scheme still says light
    const mod = await load();
    const seen: Theme[] = [];
    mod.onSystemThemeChange((t) => seen.push(t));
    await vi.waitFor(() => expect(mod.systemTheme()).toBe("dark"));
    expect(seen).toEqual(["dark"]);
  });

  it("reports native theme changes and unsubscribes from them", async () => {
    flags.tauri = true;
    native.theme = "light";
    stubMedia(true); // media says dark, native seed says light
    const mod = await load();
    const seen: Theme[] = [];
    const unsub = mod.onSystemThemeChange((t) => seen.push(t));
    await vi.waitFor(() => expect(mod.systemTheme()).toBe("light"));
    native.listeners.forEach((h) => h({ payload: "dark" }));
    expect(seen).toEqual(["light", "dark"]);
    expect(mod.systemTheme()).toBe("dark");
    unsub();
    await vi.waitFor(() => expect(native.listeners.size).toBe(0));
    native.theme = "light";
  });
});
