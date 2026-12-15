import { describe, expect, it } from "vitest";
import { encodeSessionEvent, readSessionEvent } from "./wire.js";

/** What the sandbox reads of the adapter's raw events. */
describe("a session event", () => {
  const ask = {
    questions: [
      {
        question: "Which branch?",
        options: [{ label: "main" }, { label: "dev" }]
      },
      { question: "Anything else?" }
    ]
  };

  it("reads back an ask the adapter encoded", () => {
    const event = { kind: "ask", askId: "codex:call-1", ask } as const;
    expect(readSessionEvent(encodeSessionEvent(event))).toEqual(event);
  });

  it("reads no ask a request to the person could not carry", () => {
    for (const bad of [
      { questions: [] },
      { questions: [{ question: " " }] },
      { questions: [{ question: "Which?", options: [{ label: "only" }] }] },
      {
        questions: [
          { question: "Which?", options: [{ label: "a" }, { label: "" }] }
        ]
      },
      null
    ]) {
      expect(
        readSessionEvent(
          encodeSessionEvent({
            kind: "ask",
            askId: "a",
            ask: bad as unknown as typeof ask
          })
        )
      ).toBeUndefined();
    }
  });
});
