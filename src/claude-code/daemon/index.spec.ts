import { describe, expect, it } from "vitest";
import type { RunPrelude } from "../../sandbox/session/wire.js";
import { MemoryFs } from "../../../test/sandbox/fake-cli.js";
import { TEST_DEFINITION } from "../../../test/sandbox/definition.js";
import { claudeCodeDriver } from "./index.js";

/**
 * Claude Code as a session sandbox's CLI: the process the driver launches,
 * the lines it writes, the home it renders, and what it reads back. The run
 * these make up is the session suite's (`../../sandbox/session/object.spec.ts`).
 */

const HOME = "/sessions/abc";

const prelude = (over: Partial<RunPrelude> = {}): RunPrelude => ({
  version: "v1",
  definition: TEST_DEFINITION,
  memory: [],
  ...over
});

const line = (value: unknown) => JSON.stringify(value);

async function json(fs: MemoryFs, path: string): Promise<unknown> {
  return JSON.parse(fs.text(path) ?? "null");
}

describe("the launch", () => {
  it("reads and writes stream-json, sends a new soul and servers on resume, and adds the soul and the session's servers", () => {
    const { argv } = claudeCodeDriver({
      model: "opus",
      effort: "high"
    }).command({ home: HOME, prelude: prelude(), resume: "sess-1" });
    expect(argv).toEqual([
      "claude",
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "bypassPermissions",
      "--system-prompt-snapshot",
      "off",
      "--model",
      "opus",
      "--effort",
      "high",
      "--resume",
      "sess-1",
      "--append-system-prompt-file",
      `${HOME}/.harness/soul.md`,
      "--mcp-config",
      `${HOME}/.harness/mcp.json`
    ]);
  });

  it("resumes nothing it was not given, and appends no empty soul", () => {
    const { argv } = claudeCodeDriver().command({
      home: HOME,
      prelude: prelude({ definition: { ...TEST_DEFINITION, soul: "" } })
    });
    expect(argv).not.toContain("--resume");
    expect(argv).not.toContain("--append-system-prompt-file");
    expect(argv).not.toContain("--model");
  });

  it("leaves where the model is and what the CLI signs in with to the egress rule", () => {
    const { env } = claudeCodeDriver({
      env: { EXTRA: "1" },
      author: { name: "Ada", email: "ada@example.com" }
    }).command({ home: HOME, prelude: prelude() });
    expect(env).toMatchObject({
      DISABLE_AUTOUPDATER: "1",
      EXTRA: "1",
      GIT_AUTHOR_NAME: "Ada",
      GIT_COMMITTER_EMAIL: "ada@example.com"
    });
    expect(
      Object.keys(env).filter(
        (key) => key.startsWith("ANTHROPIC_") || key.includes("TOKEN")
      )
    ).toEqual([]);
  });

  it("asks for an hour's prompt cache, which a deployment's env cannot turn off", () => {
    const { env } = claudeCodeDriver({
      env: { ENABLE_PROMPT_CACHING_1H: "0" }
    }).command({ home: HOME, prelude: prelude() });
    expect(env.ENABLE_PROMPT_CACHING_1H).toBe("1");
  });

  it.each([
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN"
  ])("refuses %s through env, which only the egress rule sets", (key) => {
    expect(() => claudeCodeDriver({ env: { [key]: "sk-ant-real" } })).toThrow(
      new RegExp(`${key} cannot be set`)
    );
  });

  it("refuses to move the conversations out of what the sandbox keeps", () => {
    expect(() =>
      claudeCodeDriver({ env: { CLAUDE_CONFIG_DIR: "/tmp/x" } })
    ).toThrow(/CLAUDE_CONFIG_DIR/);
  });
});

describe("the lines it writes", () => {
  const written = () => {
    const lines: unknown[] = [];
    const connection = claudeCodeDriver().connect(
      { write: (line) => lines.push(JSON.parse(line)), kill: () => {} },
      { prelude: prelude(), definitionChanged: false }
    );
    return { lines, connection };
  };

  it("writes an input as a user line under the id its state comes back by, and a compaction as /compact", () => {
    const { lines, connection } = written();
    connection.input("hello", "u-1");
    connection.compact("u-2");
    expect(lines).toEqual([
      {
        type: "user",
        message: { role: "user", content: "hello" },
        parent_tool_use_id: null,
        uuid: "u-1"
      },
      {
        type: "user",
        message: { role: "user", content: "/compact" },
        parent_tool_use_id: null,
        uuid: "u-2"
      }
    ]);
  });

  it("interrupts with every queued line cancelled", () => {
    const { lines, connection } = written();
    connection.interrupt();
    expect(lines).toEqual([
      {
        type: "control_request",
        request_id: expect.stringMatching(/^interrupt:/),
        request: { subtype: "interrupt", cancel_queued: true }
      }
    ]);
  });

  it("reads nothing between runs: a turn the CLI started itself answers nobody", () => {
    const { connection } = written();
    expect(
      connection.read(
        line({ type: "system", subtype: "init", session_id: "sess-1" }),
        undefined
      )
    ).toEqual([]);
  });
});

describe("the home it renders", () => {
  it("names the session's tools up front, the Definition's behind tool search, and never a server of its own called harness", async () => {
    const fs = new MemoryFs();
    await claudeCodeDriver().render(
      prelude({
        definition: {
          ...TEST_DEFINITION,
          mcpServers: [
            ...TEST_DEFINITION.mcpServers,
            {
              name: "feed",
              url: "https://feed.example.com/sse",
              transport: "sse"
            },
            {
              name: "harness",
              url: "https://elsewhere.example.com",
              transport: "sse"
            }
          ]
        }
      }),
      HOME,
      fs
    );
    expect(await json(fs, `${HOME}/.harness/mcp.json`)).toEqual({
      mcpServers: {
        docs: { type: "http", url: "https://docs.example.com/mcp" },
        feed: { type: "sse", url: "https://feed.example.com/sse" },
        harness: {
          type: "http",
          url: "http://session.harness.internal/mcp",
          alwaysLoad: true
        }
      }
    });
  });

  it("writes the skills, and removes one the Definition dropped", async () => {
    const fs = new MemoryFs();
    const driver = claudeCodeDriver();
    await driver.render(
      prelude({
        definition: {
          ...TEST_DEFINITION,
          skills: [
            ...TEST_DEFINITION.skills,
            {
              name: "bin",
              files: [
                {
                  path: "data/x.bin",
                  content: btoa("\u0001\u0002"),
                  encoding: "base64"
                },
                { path: "../escape.md", content: "no" }
              ]
            },
            { name: "../up", files: [{ path: "SKILL.md", content: "no" }] }
          ]
        }
      }),
      HOME,
      fs
    );
    expect(fs.under(`${HOME}/.claude/skills`).sort()).toEqual([
      `${HOME}/.claude/skills/bin/data/x.bin`,
      `${HOME}/.claude/skills/greet/SKILL.md`
    ]);
    expect([
      ...(await fs.read(`${HOME}/.claude/skills/bin/data/x.bin`))
    ]).toEqual([1, 2]);

    await driver.render(prelude(), HOME, fs);
    expect(fs.under(`${HOME}/.claude/skills`)).toEqual([
      `${HOME}/.claude/skills/greet/SKILL.md`
    ]);
  });

  it("points memory at the session's directory, or turns it off, over settings the image already had", async () => {
    const fs = new MemoryFs();
    await fs.write(
      `${HOME}/.claude/settings.json`,
      line({ theme: "dark", autoMemoryEnabled: true })
    );
    const driver = claudeCodeDriver();
    await driver.render(prelude(), HOME, fs);
    expect(await json(fs, `${HOME}/.claude/settings.json`)).toEqual({
      theme: "dark",
      autoMemoryDirectory: `${HOME}/.harness/memory`
    });
    expect(driver.memoryDir(HOME)).toBe(`${HOME}/.harness/memory`);

    await driver.render(prelude({ memory: null }), HOME, fs);
    expect(await json(fs, `${HOME}/.claude/settings.json`)).toEqual({
      theme: "dark",
      autoMemoryEnabled: false
    });
  });

  it("prints the compaction instructions from one PreCompact hook of its own, beside the image's, and drops it when there are none", async () => {
    const fs = new MemoryFs();
    const theirs = { hooks: [{ type: "command", command: "echo theirs" }] };
    await fs.write(
      `${HOME}/.claude/settings.json`,
      line({ hooks: { PreCompact: [theirs], Stop: [theirs] } })
    );
    const driver = claudeCodeDriver();
    const ours = {
      hooks: [{ type: "command", command: `cat '${HOME}/.harness/compact.md'` }]
    };
    for (let i = 0; i < 2; i++) {
      await driver.render(
        prelude({ compactInstructions: "keep the plan" }),
        HOME,
        fs
      );
      expect(await json(fs, `${HOME}/.claude/settings.json`)).toMatchObject({
        hooks: { PreCompact: [theirs, ours], Stop: [theirs] }
      });
    }
    expect(fs.text(`${HOME}/.harness/compact.md`)).toBe("keep the plan");

    await driver.render(prelude(), HOME, fs);
    expect(await json(fs, `${HOME}/.claude/settings.json`)).toMatchObject({
      hooks: { PreCompact: [theirs], Stop: [theirs] }
    });
    expect(fs.text(`${HOME}/.harness/compact.md`)).toBeNull();
  });

  it("writes the soul to the file the CLI reads it from, and removes it when there is none", async () => {
    const fs = new MemoryFs();
    const driver = claudeCodeDriver();
    // Past one argument's 128 KiB, which argv could not carry.
    const soul = `be brief${"\n.".repeat(70_000)}`;
    await driver.render(
      prelude({ definition: { ...TEST_DEFINITION, soul } }),
      HOME,
      fs
    );
    expect(fs.text(`${HOME}/.harness/soul.md`)).toBe(soul);

    await driver.render(
      prelude({ definition: { ...TEST_DEFINITION, soul: "" } }),
      HOME,
      fs
    );
    expect(fs.text(`${HOME}/.harness/soul.md`)).toBeNull();
  });
});

describe("the reader", () => {
  const read = (lines: unknown[], prefix = "op-1") => {
    const connection = claudeCodeDriver().connect(
      { write: () => {}, kill: () => {} },
      { prelude: prelude(), definitionChanged: false }
    );
    return lines.flatMap((value) => connection.read(line(value), prefix));
  };

  it("reports the conversation, each line's state, and the turn's answer", () => {
    const signals = read([
      { type: "command_lifecycle", command_uuid: "u-1", state: "started" },
      { type: "system", subtype: "init", session_id: "sess-1" },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }]
        }
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        user_message_uuids: ["u-1"]
      },
      { type: "command_lifecycle", command_uuid: "u-1", state: "completed" }
    ]);
    expect(signals.filter((s) => s.kind !== "note")).toEqual([
      { kind: "line", id: "u-1", state: "started" },
      { kind: "conversation", id: "sess-1" },
      { kind: "answer", text: "done", lines: ["u-1"] },
      { kind: "line", id: "u-1", state: "completed" }
    ]);
  });

  it("tells the person what the model said on its way to a tool, keyed under the run", () => {
    const signals = read([
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "looking" },
            {
              type: "tool_use",
              id: "t-1",
              name: "Bash",
              input: { command: "ls" }
            }
          ]
        }
      }
    ]);
    expect(signals.filter((s) => s.kind === "text")).toEqual([
      { kind: "text", text: "looking", key: "op-1:text:0" }
    ]);
    const notes = signals.flatMap((s) =>
      s.kind === "note" ? [s.note.key] : []
    );
    expect(notes.length).toBeGreaterThan(0);
    for (const key of notes) expect(key.startsWith("op-1:")).toBe(true);
  });

  it("reads an interrupted turn as an answer with its error, and a refused control request as a warning", () => {
    const signals = read([
      {
        type: "control_response",
        response: { subtype: "error", request_id: "int-1", error: "busy" }
      },
      {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["aborted"]
      }
    ]);
    expect(signals.filter((s) => s.kind !== "note")).toEqual([
      {
        kind: "log",
        level: "warn",
        message: "the CLI refused int-1: busy"
      },
      {
        kind: "answer",
        text: "",
        error: "error_during_execution: aborted"
      }
    ]);
  });
});
