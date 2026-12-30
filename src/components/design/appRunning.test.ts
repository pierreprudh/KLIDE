import { describe, expect, it } from "vitest";
import { hasApp } from "./appRunning";

const status = (running: boolean) => ({ running, command: "npm run dev", url: null, tail: "", exitCode: null });
const found = (project: string[], other: string[] = []) => ({ project, other });

describe("whether there is an app to show", () => {
  it("is the project's own server, or one Klide runs for it", () => {
    expect(hasApp(found(["http://localhost:5173/"]), null, [])).toBe(true);
    expect(hasApp(found([]), status(true), [])).toBe(true);
    expect(hasApp(found([]), status(false), [])).toBe(false);
    expect(hasApp(null, null, [])).toBe(false);
  });

  it("is not another project's server, unless this conversation was sent there", () => {
    const other = found([], ["http://localhost:8080/"]);
    expect(hasApp(other, null, [])).toBe(false);
    expect(hasApp(other, null, ["", undefined])).toBe(false);
    expect(hasApp(other, null, ["http://127.0.0.1:8080/admin"])).toBe(true);
    // It was the app's page, and its server is gone.
    expect(hasApp(other, null, ["http://localhost:5173/"])).toBe(false);
  });
});
