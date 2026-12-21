import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SideQuestionToggle } from "./SideQuestionToggle";

const defaults = {
  conversationId: "main-chat",
  invokedFor: undefined as string | undefined,
  open: false,
  hasHistory: false,
  working: false,
  panelId: "btw-pane-main-chat",
  onOpen: () => {},
};

describe("side question toggle visibility", () => {
  it("shows nothing in a chat where /btw has not been invoked, even with saved history", () => {
    expect(renderToStaticMarkup(<SideQuestionToggle {...defaults} />)).toBe("");
    expect(renderToStaticMarkup(<SideQuestionToggle {...defaults} hasHistory />)).toBe("");
  });

  it("does not carry the control into a different chat", () => {
    expect(renderToStaticMarkup(<SideQuestionToggle {...defaults} invokedFor="previous-chat" />)).toBe("");
  });

  it("leaves closing to the pane, and offers the way back once closed", () => {
    expect(renderToStaticMarkup(<SideQuestionToggle {...defaults} invokedFor="main-chat" open />)).not.toContain("<button");
    expect(renderToStaticMarkup(<SideQuestionToggle {...defaults} invokedFor="main-chat" hasHistory />)).toContain("Reopen side question");
  });

  it("says when an answer is still being written behind the closed pane", () => {
    expect(renderToStaticMarkup(<SideQuestionToggle {...defaults} invokedFor="main-chat" working />)).toContain("answering");
  });
});
