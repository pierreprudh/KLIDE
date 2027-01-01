import { describe, expect, it } from "vitest";
import { githubParts } from "./githubMarkdown";

const plain = (text: string) => githubParts(text).map(part => part.body).join("|");

describe("GitHub's Markdown", () => {
  it("cuts folded sections out, keeping an inner one for later", () => {
    expect(githubParts("Before\n<details><summary>All <b>numbers</b></summary>\n\nA\n<details>\n<summary>Inner</summary>\nB\n</details>\n</details>\nAfter")).toEqual([
      { body: "Before" },
      { summary: "All numbers", body: "A\n<details>\n<summary>Inner</summary>\nB\n</details>" },
      { body: "After" },
    ]);
  });
  it("still shows a section nobody closed or named", () => {
    expect(githubParts("<details>\nHidden")).toEqual([{ summary: "Details", body: "Hidden" }]);
  });
  it("keeps task lists flat and drops template comments", () => {
    expect(plain("<!-- Say why -->\n* [X] Done\n  1. [ ] Open")).toBe("- [x] Done\n- [ ] Open");
  });
  it("turns pictures and badges into links", () => {
    expect(plain('![Before](https://a.b/1.png) [![CI](https://a.b/ci.svg)](https://a.b/run) <img alt="After" src="https://a.b/2.png">'))
      .toBe("[Before](https://a.b/1.png) [CI](https://a.b/run) [After](https://a.b/2.png)");
  });
  it("leaves code alone", () => {
    const code = "Use `<details>` here\n\n```html\n<!-- kept -->\n\n<details>\n* [X] kept\n```";
    expect(githubParts(code)).toEqual([{ body: "Use `<details>` here" }, { body: code.slice(code.indexOf("```")) }]);
  });
  it("drops tags but not their words, and never a comparison", () => {
    expect(plain("<sub>Small</sub> if a < b and c > d")).toBe("Small if a < b and c > d");
  });
  it("gives each block of text, and a list with air in it only one", () => {
    expect(plain("#### Why\n\nBecause\nso\n\n\n1. One\n\n2. Two\n\nEnd")).toBe("### Why|Because\nso|1. One\n2. Two|End");
  });
});
