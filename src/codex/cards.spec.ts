import { ENTRY_SECTION_MAX_CHARS } from "@dynamicagents/agents-core/artifacts";
import { describe, expect, it } from "vitest";
import { itemCompletedCard, itemStartedCard, planCard } from "./cards.js";

/**
 * Codex's items as transcript cards. The items are the app-server's
 * `ThreadItem`s as `item/started` and `item/completed` carry them.
 */

describe("an item's start", () => {
  it("shows a command running, under the item's id", () => {
    expect(
      itemStartedCard({
        type: "commandExecution",
        id: "c-1",
        command: "npm test\n  --watch=false",
        status: "inProgress"
      })
    ).toEqual({
      text: "npm test",
      detail: {
        ref: "c-1",
        status: "running",
        title: "Shell",
        sections: [
          {
            label: "Command",
            body: "npm test\n  --watch=false",
            format: "code"
          }
        ]
      }
    });
  });

  it("shows a file change by its paths' ends, with every diff", () => {
    const card = itemStartedCard({
      type: "fileChange",
      id: "f-1",
      changes: [
        { path: "/workspace/repo/src/deep/a.ts", diff: "-a\n+b" },
        { path: "README.md", diff: "+c" }
      ]
    })!;
    expect(card.text).toBe("…/src/deep/a.ts, README.md");
    expect(card.detail.sections).toEqual([
      {
        label: "Diff",
        body: "@@ /workspace/repo/src/deep/a.ts @@\n-a\n+b\n@@ README.md @@\n+c",
        format: "diff"
      }
    ]);
  });

  it("names an MCP call by its server and tool", () => {
    expect(
      itemStartedCard({
        type: "mcpToolCall",
        id: "m-1",
        server: "harness",
        tool: "ask_user",
        arguments: { question: "Which branch?" }
      })
    ).toMatchObject({
      text: "Which branch?",
      detail: { title: "harness · ask_user", status: "running" }
    });
  });

  it("shows a tool call's input only when it has one", () => {
    const sections = (item: Record<string, unknown>) =>
      (itemStartedCard(item)?.detail?.sections ?? []).map((s) => s.label);
    expect(
      sections({ type: "dynamicToolCall", id: "d-1", tool: "lookup" })
    ).toEqual([]);
    expect(
      sections({
        type: "dynamicToolCall",
        id: "d-2",
        tool: "lookup",
        arguments: { q: "x" }
      })
    ).toEqual(["Input"]);
  });

  it("names the agent tools by what they do", () => {
    expect(
      itemStartedCard({
        type: "collabAgentToolCall",
        id: "a-1",
        tool: "wait",
        receiverThreadIds: ["th-a", "th-b"]
      })
    ).toMatchObject({ text: "2 agents", detail: { title: "Wait for agents" } });
  });

  it("makes no card of an item that is not one, or has no id", () => {
    expect(itemStartedCard({ type: "agentMessage", id: "x" })).toBeUndefined();
    expect(itemStartedCard({ type: "reasoning", id: "x" })).toBeUndefined();
    expect(itemStartedCard({ type: "commandExecution" })).toBeUndefined();
  });
});

describe("an item's completion", () => {
  it("is ok for a command that exits 0, and an error otherwise", () => {
    expect(
      itemCompletedCard({
        type: "commandExecution",
        id: "c-1",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "1 passed\n"
      })
    ).toEqual({
      text: "1 passed",
      detail: {
        ref: "c-1",
        status: "ok",
        sections: [{ label: "Output", body: "1 passed\n", format: "code" }]
      }
    });
    expect(
      itemCompletedCard({
        type: "commandExecution",
        id: "c-2",
        status: "failed",
        exitCode: 2
      })
    ).toMatchObject({ text: "exit 2", detail: { status: "error" } });
  });

  it("clips what it carries", () => {
    const card = itemCompletedCard({
      type: "commandExecution",
      id: "c-1",
      status: "completed",
      exitCode: 0,
      aggregatedOutput: "x".repeat(ENTRY_SECTION_MAX_CHARS * 2)
    })!;
    expect(card.detail.sections![0]!.body.length).toBeLessThan(
      ENTRY_SECTION_MAX_CHARS + 100
    );
    expect(card.text.length).toBeLessThanOrEqual(120);
  });

  it("gives an MCP call's text, or its error", () => {
    expect(
      itemCompletedCard({
        type: "mcpToolCall",
        id: "m-1",
        status: "completed",
        result: { content: [{ type: "text", text: "main" }] }
      })
    ).toMatchObject({
      text: "main",
      detail: {
        status: "ok",
        sections: [{ label: "Result", body: "main", format: "text" }]
      }
    });
    expect(
      itemCompletedCard({
        type: "mcpToolCall",
        id: "m-2",
        status: "failed",
        error: { message: "unauthorized" }
      })
    ).toMatchObject({ text: "unauthorized", detail: { status: "error" } });
  });

  it("shows a reasoning summary, and the compactions", () => {
    expect(
      itemCompletedCard({
        type: "reasoning",
        id: "r-1",
        summary: ["**Reading**", { text: "the tests" }]
      })
    ).toEqual({
      text: "Thought",
      detail: {
        ref: "r-1",
        title: "Thinking",
        sections: [
          {
            label: "Summary",
            body: "**Reading**\n\nthe tests",
            format: "markdown"
          }
        ]
      }
    });
    expect(
      itemCompletedCard({ type: "contextCompaction", id: "cc-1" })
    ).toMatchObject({ text: "Compacted the conversation" });
  });

  it("says what an agent the root started did", () => {
    expect(
      itemCompletedCard({
        type: "subAgentActivity",
        id: "s-1",
        agentPath: "researcher",
        kind: "interrupted"
      })
    ).toMatchObject({
      text: "researcher interrupted",
      detail: { title: "Agent", status: "error" }
    });
  });
});

describe("a turn's plan", () => {
  it("is one checklist per turn, headed by the step in progress", () => {
    expect(
      planCard("t-1", [
        { step: "Read", status: "completed" },
        { step: "Fix", status: "inProgress" },
        { step: "Test", status: "pending" }
      ])
    ).toEqual({
      text: "Fix · 1/3 done",
      detail: {
        ref: "plan:t-1",
        title: "Todos",
        checklist: [
          { text: "Read", state: "done" },
          { text: "Fix", state: "active" },
          { text: "Test", state: "pending" }
        ]
      }
    });
  });
});
