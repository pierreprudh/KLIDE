import { expect, it } from "vitest";
import cases from "../src-tauri/src/sensitive_paths.cases.json";
import { holdsBackText } from "./sensitivePaths";

// The same cases as Rust's `sensitive_paths::tests`.
it.each([...cases.sensitive, ...cases.unasked])("holds back %s", (path) => expect(holdsBackText(path)).toBe(true));
it.each(cases.ordinary)("sends %s", (path) => expect(holdsBackText(path)).toBe(false));
