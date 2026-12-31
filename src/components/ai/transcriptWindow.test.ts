import { describe, expect, it } from "vitest";
import type { Msg } from "./types";
import { transcriptScreen, transcriptTailStart, transcriptWindowStart, transcriptWindowEnd, TRANSCRIPT_PAGE_TURNS } from "./transcriptWindow";

function exchanges(count: number): Msg[] {
  return Array.from({ length: count }, (_, i): Msg[] => [
    { role: "user", content: `Question ${i}` },
    { role: "assistant", content: "Reading", toolCalls: [{ id: `call-${i}`, name: "read_file", args: {} }] },
    { role: "tool", content: "Result", toolName: "read_file", toolCallId: `call-${i}` },
    { role: "assistant", content: `Answer ${i}` },
  ]).flat();
}

describe("transcript rendering window", () => {
  it("retains complete exchanges, including tool calls and results", () => {
    const messages = exchanges(100);
    const start = transcriptWindowStart(messages);
    expect(start).toBe(76 * 4);
    expect(messages[start]).toEqual({ role: "user", content: "Question 76" });
    expect(messages.slice(start)).toHaveLength(24 * 4);
  });

  it("reveals earlier exchanges until the beginning is reachable", () => {
    const messages = exchanges(50);
    const first = transcriptWindowStart(messages);
    const earlier = transcriptWindowStart(messages, TRANSCRIPT_PAGE_TURNS, first);
    expect(earlier).toBe(10 * 4);
    expect(transcriptWindowStart(messages, TRANSCRIPT_PAGE_TURNS, earlier)).toBe(0);
    expect(messages).toHaveLength(200);
  });

  it("bounds forward pages and reaches the end without moving backwards", () => {
    const messages = exchanges(100);
    expect(transcriptWindowEnd(messages, 0)).toBe(96);
    expect(transcriptWindowEnd(messages, 96)).toBe(192);
    expect(transcriptWindowEnd(messages, 96 * 4)).toBe(messages.length);
    // Prepending 16 exchanges keeps 8 of the old page for its scroll anchor.
    const start = transcriptWindowStart(messages, TRANSCRIPT_PAGE_TURNS, 76 * 4);
    expect(start).toBe(60 * 4);
    expect(transcriptWindowEnd(messages, start)).toBe(84 * 4);
  });

  it("keeps the active answer mounted even with many queued prompts", () => {
    const messages: Msg[] = [
      ...exchanges(30),
      ...Array.from({ length: 40 }, (): Msg => ({ role: "user", content: "Next", queueState: "queued" })),
    ];
    expect(transcriptWindowStart(messages)).toBe(6 * 4);
  });

  it("counts observer and worker follow-ups as whole exchanges", () => {
    const messages: Msg[] = [
      ...exchanges(1),
      { role: "system", content: "Observer finished", observer: { shellId: "shell-1" } },
      { role: "assistant", content: "Observer answer" },
      { role: "system", content: "Worker finished", workerReport: { childRunId: "worker-1", ok: true } },
      { role: "assistant", content: "Worker answer" },
    ];
    expect(transcriptWindowStart(messages, 2)).toBe(4);
    expect(transcriptWindowStart(messages, 1)).toBe(6);
  });

  it("keeps short histories and a single long tool exchange intact", () => {
    expect(transcriptWindowStart([])).toBe(0);
    expect(transcriptWindowStart(exchanges(3))).toBe(0);
    const messages: Msg[] = [{ role: "user", content: "Work" }, ...Array.from({ length: 200 }, (): Msg => ({ role: "assistant", content: "Step" }))];
    expect(transcriptWindowStart(messages)).toBe(0);
  });
});

describe("the tail a switch draws first", () => {
  it("fills a tall window with whole exchanges and no more", () => {
    const messages = exchanges(100);
    const from = transcriptWindowStart(messages, 60);
    const start = transcriptTailStart(messages, from);
    expect(start).toBeGreaterThan(from);
    expect(messages[start].role).toBe("user");
    // Three lines an exchange; tool rows are folded and count for nothing.
    expect((messages.length - start) / 4).toBe(30);
  });

  it("draws one long answer with its question", () => {
    const messages: Msg[] = [...exchanges(10), { role: "user", content: "Explain" }, { role: "assistant", content: "word ".repeat(4000) }];
    expect(transcriptTailStart(messages, 0)).toBe(40);
  });

  it("never starts before the window, and takes a short thread whole", () => {
    expect(transcriptTailStart(exchanges(3), 0)).toBe(0);
    expect(transcriptTailStart(exchanges(12), 8 * 4)).toBe(8 * 4);
    expect(transcriptTailStart([], 0)).toBe(0);
  });
});

describe("the screen a reader comes back to", () => {
  it("starts on the exchange being read and fills the window below it", () => {
    const messages = exchanges(100);
    // Reading the answer of exchange 50: its question is drawn above it.
    const screen = transcriptScreen(messages, 50 * 4 + 3, 0, messages.length);
    expect(screen.start).toBe(50 * 4);
    expect(messages[screen.end].role).toBe("user");
    expect((screen.end - screen.start) / 4).toBeGreaterThanOrEqual(30);
    expect((screen.end - screen.start) / 4).toBeLessThan(33);
  });

  it("stays inside the part of the thread that is drawn", () => {
    const messages = exchanges(20);
    expect(transcriptScreen(messages, 3 * 4, 3 * 4, 10 * 4)).toEqual({ start: 3 * 4, end: 10 * 4 });
    expect(transcriptScreen(messages, 19 * 4, 0, messages.length)).toEqual({ start: 19 * 4, end: messages.length });
  });
});
