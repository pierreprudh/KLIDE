import { describe, expect, it } from "vitest";
import { ask, askPullRequest, closeTab, ONE_TAB, showsApp, showsPullRequest, tabLabel, withApp, withIcon, withPage, withServers, withTitle } from "./previewTabs";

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

  it("gives a pull request one tab, beside the app's or alone", () => {
    const pr = { repo: "o/r", number: 7 };
    const alone = askPullRequest(undefined, pr);
    expect(alone).toMatchObject({ active: 0, tabs: [{ pr }] });
    expect([showsApp(alone), showsPullRequest(alone), tabLabel(alone.tabs[0])]).toEqual([false, pr, "#7"]);
    const beside = askPullRequest(both, pr);
    expect(beside).toMatchObject({ active: 2, tabs: [{}, {}, { pr }] });
    expect(tabLabel(withTitle(beside, 2, "Fit the chart").tabs[2])).toBe("Fit the chart");
    expect(askPullRequest({ ...beside, active: 0 }, { repo: "O/R", number: 7 })).toMatchObject({ active: 2, tabs: { length: 3 } });
    expect(askPullRequest(beside, { repo: "o/r", number: 8 }).tabs).toHaveLength(4);
  });

  it("never shows a page on a pull request's tab", () => {
    const alone = askPullRequest(undefined, { repo: "o/r", number: 7 });
    expect(withApp(alone)).toMatchObject({ active: 1, tabs: [{ id: 1 }, { id: 0 }] });
    for (const url of [null, APP]) {
      const asked = ask(alone, { url, fromAgent: true });
      expect(asked).toMatchObject({ active: 1, tabs: [{ id: 1, request: { url } }, { id: 0 }] });
      expect(asked.tabs[0].pinned).toBeUndefined();
    }
    // Closed, it says nothing about a server.
    const closed = closeTab(askPullRequest(open, { repo: "o/r", number: 7 }), 1);
    expect(closed).toMatchObject({ active: 0, tabs: [{ id: 0 }], closed: [] });
  });
});
