import { describe, expect, it } from "vitest";
import { ask, closeTab, ONE_TAB, tabLabel, withApp, withIcon, withPage, withServers } from "./previewTabs";

const APP = "http://localhost:5173/", BOOK = "http://localhost:6006/";
const open = withPage(ONE_TAB, 0, APP + "inbox", "Fieldwork");
const both = withServers(open, [APP, BOOK]);

describe("preview tabs", () => {
  it("has one tab per server, whichever way its address is written", () => {
    expect(both.tabs.map(tabLabel)).toEqual(["Fieldwork", "localhost:6006"]);
    expect(both.active).toBe(0);
    expect(withServers(both, ["http://127.0.0.1:5173/", BOOK])).toBe(both);
  });

  it("drops a tab nobody opened when its server goes, and keeps one that shows a page", () => {
    expect(withServers(both, [APP]).tabs).toHaveLength(1);
    expect(withServers(withPage(both, 1, BOOK, "Storybook"), [APP]).tabs).toHaveLength(2);
  });

  it("takes the page's icon, and drops it for a page without one", () => {
    const marked = withIcon(both, 0, "data:image/png;base64,AA");
    expect(marked.tabs[0].icon).toBe("data:image/png;base64,AA");
    expect(withIcon(marked, 0, "data:image/png;base64,AA")).toBe(marked);
    expect(withIcon(marked, 0, undefined).tabs[0].icon).toBeUndefined();
  });

  it("shows an agent's page on the tab of its server, or opens one", () => {
    const settings = { url: APP + "settings", fromAgent: true };
    expect(ask(ONE_TAB, settings)).toMatchObject({ active: 0, tabs: [{ request: settings }] });
    expect(ask({ ...both, active: 1 }, settings)).toMatchObject({ active: 0, tabs: [{ request: settings }, {}] });
    expect(ask(open, { url: BOOK, fromAgent: true })).toMatchObject({ active: 1, tabs: [{}, { pinned: BOOK }] });
    expect(ask(both, { url: null, fromAgent: true })).toMatchObject({ active: 0, tabs: [{ request: { url: null } }, {}] });
  });

  it("keeps a closed tab closed until an agent asks for it", () => {
    const closed = closeTab({ ...both, active: 1 }, 1);
    expect(closed).toMatchObject({ active: 0, tabs: [{ id: 0 }], closed: ["6006"] });
    expect(withServers(closed, [APP, BOOK]).tabs).toHaveLength(1);
    expect(ask(closed, { url: BOOK, fromAgent: true })).toMatchObject({ active: 1, closed: [] });
  });

  it("closes the app's own tab too, never the last one, and brings it back by hand", () => {
    const book = closeTab(both, 0);
    expect(book).toMatchObject({ active: 1, tabs: [{ id: 1, pinned: BOOK }], closed: ["5173"] });
    expect(closeTab(book, 1)).toBe(book);
    expect(withServers(book, [APP, BOOK])).toBe(book);
    // An agent asking for the app gets its own tab back, so by hand there is no second one.
    const asked = ask(book, { url: APP, fromAgent: true });
    expect(asked.tabs.map(tabLabel)).toEqual(["localhost:6006", "localhost:5173"]);
    expect(withApp(asked)).toBe(asked);
    expect(withServers(asked, [APP, BOOK])).toBe(asked);
    expect(withApp(book)).toMatchObject({ active: 2, tabs: [{ id: 2 }, { id: 1 }] });
    expect(withApp(both)).toBe(both);
  });
});
