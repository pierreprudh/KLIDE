import { describe, expect, it } from "vitest";
import { keepReadingPlace, readingPlace } from "./readingPlace";
import type { Msg } from "./types";

const thread = (...contents: string[]): Msg[] => contents.map((content, i) => ({ role: i % 2 ? "assistant" : "user", content }));
const place = { message: 1, offset: -40, start: 0, end: null };

describe("where a conversation was left", () => {
  it("is where it opens again", () => {
    const messages = thread("Question", "Answer", "Thanks");
    keepReadingPlace("a", messages, place);
    expect(readingPlace("a", messages)).toEqual(place);
    expect(readingPlace("b", messages)).toBeNull();
  });

  it("gives way to messages that came in since", () => {
    keepReadingPlace("a", thread("Question", "Answer"), place);
    expect(readingPlace("a", thread("Question", "Answer", "More"))).toBeNull();
    // An answer that went on growing counts too.
    expect(readingPlace("a", thread("Question", "Answer, continued"))).toBeNull();
  });

  it("is dropped once it is left at its end", () => {
    const messages = thread("Question", "Answer");
    keepReadingPlace("a", messages, place);
    keepReadingPlace("a", messages, null);
    expect(readingPlace("a", messages)).toBeNull();
  });

  it("keeps the last hundred", () => {
    const messages = thread("Question", "Answer");
    for (let i = 0; i <= 100; i++) keepReadingPlace(`c${i}`, messages, place);
    expect(readingPlace("c0", messages)).toBeNull();
    expect(readingPlace("c1", messages)).toEqual(place);
    expect(readingPlace("c100", messages)).toEqual(place);
  });
});
