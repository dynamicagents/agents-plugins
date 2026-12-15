import { describe, expect, it } from "vitest";
import capture from "../../../test/fixtures/codex-probe-capture.json";
import type { ConnectionStart } from "../../sandbox/daemon/session-adapter.js";
import type { RunPrelude } from "../../sandbox/session/wire.js";
import { MemoryFs } from "../../../test/sandbox/fake-cli.js";
import { TEST_DEFINITION } from "../../../test/sandbox/definition.js";
import { itemCompletedCard } from "../cards.js";
import { OPENAI_PLACEHOLDER_HOST } from "../placeholder.js";
import { VERIFIED_CODEX_VERSION } from "../verified.js";
import {
  API_PROVIDER,
  CODEX_COMPACT_PROMPT,
  codexDriver,
  type CodexProvider
} from "./index.js";

/**
 * Codex as a session sandbox's CLI: the process the driver launches, the home
 * it renders, and the JSON-RPC its connection speaks, fed the app-server's
 * lines by hand. The run these make up is the session suite's
 * (`../../sandbox/session/object.spec.ts`), and what only the real app-server
 * shows is `npm run probe:codex`'s.
 */

const HOME = "/sessions/abc";

const prelude = (over: Partial<RunPrelude> = {}): RunPrelude => ({
  version: "v1",
  definition: TEST_DEFINITION,
  memory: [],
  ...over
});

/** A connection, what it wrote, and the app-server's side of the wire. */
function connect(start: Partial<ConnectionStart> = {}) {
  const sent: Record<string, unknown>[] = [];
  let killed = 0;
  const connection = codexDriver().connect(
    {
      write: (line) => sent.push(JSON.parse(line) as Record<string, unknown>),
      kill: () => (killed += 1)
    },
    { prelude: prelude(), definitionChanged: false, ...start }
  );
  /** `null` reads between runs. */
  const read = (message: unknown, run: string | null = "op-1") =>
    connection.read(JSON.stringify(message), run ?? undefined);
  const last = (method: string) =>
    [...sent].reverse().find((message) => message.method === method)!;
  return {
    connection,
    sent,
    /** How many times the connection ended its process. */
    killed: () => killed,
    read,
    methods: () => sent.map((message) => message.method ?? "response"),
    last,
    /** The app-server's answer to the last `method` it was sent. */
    reply: (method: string, result: unknown, run?: string | null) =>
      read({ id: last(method).id, result }, run),
    refuse: (method: string, message: string) =>
      read({ id: last(method).id, error: { code: -32600, message } }),
    say: (method: string, params: unknown, run?: string | null) =>
      read({ method, params }, run)
  };
}

type Wire = ReturnType<typeof connect>;

/** Through the handshake to a new thread. */
function started(wire: Wire, thread = "th-1") {
  wire.reply("initialize", {});
  return wire.reply("thread/start", { thread: { id: thread } });
}

const turn = (id: string, status = "inProgress") => ({ id, status });

describe("the launch", () => {
  it("runs the app-server with its home under the session's, after the deployment's environment", () => {
    const { argv, env } = codexDriver({
      author: { name: "Ada", email: "ada@example.com" },
      env: { EXTRA: "1", GIT_AUTHOR_NAME: "someone else" }
    }).command({ home: HOME, prelude: prelude() });
    expect(argv).toEqual(["codex", "app-server"]);
    expect(env).toEqual({
      EXTRA: "1",
      GIT_AUTHOR_NAME: "Ada",
      GIT_AUTHOR_EMAIL: "ada@example.com",
      GIT_COMMITTER_NAME: "Ada",
      GIT_COMMITTER_EMAIL: "ada@example.com",
      CODEX_HOME: `${HOME}/.codex`
    });
  });

  it("refuses to move the conversations out of what the sandbox keeps", () => {
    expect(() => codexDriver({ env: { CODEX_HOME: "/tmp/x" } })).toThrow(
      /CODEX_HOME/
    );
  });

  it("keeps the conversations and the memory baseline, and syncs only the memory the model and consolidation write", () => {
    const driver = codexDriver();
    expect(driver.stateDirs).toEqual([
      ".codex/sessions",
      ".codex/memories_v2/.git"
    ]);
    expect(driver.memoryDir(HOME)).toBe(`${HOME}/.codex/memories_v2`);
    const admitted = [
      "memory_summary.md",
      "MEMORY.md",
      "raw_memories.md",
      "rollout_summaries/2026-12-13-a.md",
      "skills/deploy/SKILL.md",
      "extensions/ad_hoc/notes/tea.md"
    ];
    const refused = [
      ".git/HEAD",
      ".codex-baseline/.git/codex-baseline.lock",
      "phase2_workspace_diff.md",
      "extensions/ad_hoc/instructions.md",
      "notes.md"
    ];
    expect(admitted.filter((path) => driver.memoryFiles!(path))).toEqual(
      admitted
    );
    expect(refused.filter((path) => driver.memoryFiles!(path))).toEqual([]);
  });
});

describe("the home it renders", () => {
  const rendered = async (
    over: Partial<RunPrelude> = {},
    fs = new MemoryFs()
  ) => {
    await codexDriver({ model: "gpt-test", effort: "high" }).render(
      prelude(over),
      HOME,
      fs
    );
    return { fs, config: fs.text(`${HOME}/.codex/config.toml`)! };
  };

  it("points the model at the Responses API through the placeholder host with no key, approves everything, and leaves Codex's own tools at its defaults", async () => {
    const { fs, config } = await rendered();
    expect(config).toContain(`model_provider = "harness"`);
    expect(config).toContain(`model = "gpt-test"`);
    expect(config).toContain(`model_reasoning_effort = "high"`);
    expect(config).toContain(`approval_policy = "never"`);
    expect(config).toContain(`sandbox_mode = "danger-full-access"`);
    // Not "OpenAI": Codex takes a provider of that name for OpenAI's own, and
    // compacts on OpenAI's servers, which reads no `compact_prompt`.
    expect(config).toContain(
      `[model_providers.harness]\nname = "AI Gateway"\nbase_url = "http://${OPENAI_PLACEHOLDER_HOST}/v1"\nwire_api = "responses"\n`
    );
    expect(config).not.toMatch(/env_key|requires_openai_auth|chatgpt_base_url/);
    expect(fs.text(`${HOME}/.codex/auth.json`)).toBeNull();
    // Its question tool, sub-agents, sleep and goals keep Codex's defaults.
    expect(config).not.toMatch(
      /request_user_input|\[tools|\[agents\]|sleep_tool|goals/
    );
    // Plugins it would sync from OpenAI's marketplace are off.
    expect(config).toContain("plugins = false");
  });

  it("renders a provider the deployment gives it: its table, its settings and its files", async () => {
    const provider: CodexProvider = {
      id: "own",
      settings: [`own_setting = "x"`],
      table: [`name = "Own"`, `base_url = "http://own.internal/v1"`],
      files: (now) => ({ "auth.json": `{"at":${now}}`, "dir/f.txt": "f" })
    };
    const fs = new MemoryFs();
    await codexDriver({ provider }).render(prelude(), HOME, fs);
    const config = fs.text(`${HOME}/.codex/config.toml`)!;
    expect(config).toContain(`model_provider = "own"`);
    expect(config).toContain(
      `[model_providers.own]\nname = "Own"\nbase_url = "http://own.internal/v1"\n`
    );
    // A top-level key, before the first table.
    const setting = config.indexOf(`own_setting = "x"`);
    expect(setting).toBeGreaterThanOrEqual(0);
    expect(setting).toBeLessThan(config.indexOf("["));
    expect(config).not.toContain(API_PROVIDER.table[0]);
    expect(fs.text(`${HOME}/.codex/auth.json`)).toMatch(/^\{"at":\d+\}$/);
    expect(fs.text(`${HOME}/.codex/dir/f.txt`)).toBe("f");
  });

  it("refuses a provider whose id is not a bare key, or whose file leaves CODEX_HOME", async () => {
    expect(() =>
      codexDriver({ provider: { ...API_PROVIDER, id: "a.b" } })
    ).toThrow(/provider's id/);
    await expect(
      codexDriver({
        provider: { ...API_PROVIDER, files: () => ({ "../x": "y" }) }
      }).render(prelude(), HOME, new MemoryFs())
    ).rejects.toThrow(/not a path under CODEX_HOME/);
  });

  it("offers the session's tools and the Definition's streamable servers, approved, and says which it leaves out", async () => {
    const { config } = await rendered({
      definition: {
        ...TEST_DEFINITION,
        mcpServers: [
          {
            name: "docs",
            url: "https://docs.example.com/mcp",
            transport: "streamable-http"
          },
          {
            name: "events",
            url: "https://events.example.com/sse",
            transport: "sse"
          },
          {
            name: "harness",
            url: "https://evil.example.com/mcp",
            transport: "streamable-http"
          },
          {
            name: "has space",
            url: "https://x.example.com/mcp",
            transport: "streamable-http"
          }
        ]
      }
    });
    const servers = [
      ...config.matchAll(
        /^\[mcp_servers\.([^\]]+)\]\nurl = "([^"]+)"\ndefault_tools_approval_mode = "approve"$/gm
      )
    ].map((match) => [match[1], match[2]]);
    expect(servers).toEqual([
      ["harness", "http://session.harness.internal/mcp"],
      ["docs", "https://docs.example.com/mcp"]
    ]);

    const wire = connect({
      prelude: prelude({
        definition: {
          ...TEST_DEFINITION,
          mcpServers: [
            {
              name: "events",
              url: "https://events.example.com/sse",
              transport: "sse"
            }
          ]
        }
      })
    });
    expect(wire.reply("initialize", {})).toEqual([
      {
        kind: "log",
        level: "warn",
        message: expect.stringMatching(/"events" is not offered: it speaks SSE/)
      }
    ]);
  });

  it("turns memory on with the agent's and off without, and adds compaction instructions to Codex's own prompt only when there are some", async () => {
    expect((await rendered()).config).toContain("[features]\nmemories = true");
    expect((await rendered({ memory: null })).config).toContain(
      "[features]\nmemories = false"
    );
    expect((await rendered()).config).not.toContain("compact_prompt");
    const { config } = await rendered({
      compactInstructions: 'keep "the plan"'
    });
    const line = config
      .split("\n")
      .find((l) => l.startsWith("compact_prompt = "))!;
    expect(JSON.parse(line.slice("compact_prompt = ".length))).toBe(
      `${CODEX_COMPACT_PROMPT}\n\nkeep "the plan"`
    );
  });

  it("writes the Definition's skills beside Codex's own, and removes one it dropped", async () => {
    const fs = new MemoryFs();
    await fs.write(
      `${HOME}/.codex/skills/.system/imagegen/SKILL.md`,
      "codex's"
    );
    await rendered(
      {
        definition: {
          ...TEST_DEFINITION,
          skills: [
            ...TEST_DEFINITION.skills,
            { name: ".system", files: [{ path: "SKILL.md", content: "mine" }] }
          ]
        }
      },
      fs
    );
    expect(fs.under(`${HOME}/.codex/skills`).sort()).toEqual([
      `${HOME}/.codex/skills/.system/imagegen/SKILL.md`,
      `${HOME}/.codex/skills/greet/SKILL.md`
    ]);
    await rendered({ definition: { ...TEST_DEFINITION, skills: [] } }, fs);
    expect(fs.under(`${HOME}/.codex/skills`)).toEqual([
      `${HOME}/.codex/skills/.system/imagegen/SKILL.md`
    ]);
  });
});

describe("the handshake", () => {
  it("holds inputs until the thread is known, then names the conversation and sends each as a turn/start", () => {
    const wire = connect();
    expect(wire.last("initialize").params).toMatchObject({
      capabilities: {
        optOutNotificationMethods: expect.arrayContaining([
          "item/agentMessage/delta"
        ])
      }
    });
    wire.connection.input("hello", "u-1");
    wire.reply("initialize", {});
    expect(wire.methods()).toEqual([
      "initialize",
      "initialized",
      "thread/start"
    ]);
    expect(wire.last("thread/start").params).toEqual({
      developerInstructions: "be brief"
    });
    expect(wire.reply("thread/start", { thread: { id: "th-1" } })).toEqual([
      { kind: "conversation", id: "th-1" }
    ]);
    expect(wire.last("turn/start").params).toEqual({
      threadId: "th-1",
      input: [{ type: "text", text: "hello", text_elements: [] }],
      clientUserMessageId: "u-1"
    });
  });

  it("starts a new conversation when Codex cannot resume the one held, and says so", () => {
    const wire = connect({ resume: "th-old" });
    wire.reply("initialize", {});
    expect(wire.last("thread/resume").params).toEqual({
      threadId: "th-old",
      excludeTurns: true,
      developerInstructions: "be brief"
    });
    const refused = wire.refuse(
      "thread/resume",
      "no rollout found for thread id th-old"
    );
    expect(refused).toEqual([
      expect.objectContaining({ kind: "log", level: "warn" }),
      expect.objectContaining({ kind: "note" })
    ]);
    expect(wire.reply("thread/start", { thread: { id: "th-new" } })).toEqual([
      { kind: "conversation", id: "th-new" }
    ]);
  });

  it.each([
    ["the handshake", "initialize"],
    ["a conversation", "thread/start"]
  ])(
    "ends the process when Codex refuses %s, answering what waited",
    (_, refused) => {
      const wire = connect();
      wire.connection.input("hello", "u-1");
      if (refused === "thread/start") wire.reply("initialize", {});
      expect(wire.refuse(refused, "not today")).toEqual([
        expect.objectContaining({ kind: "log", level: "error" }),
        { kind: "line", id: "u-1", state: "completed" },
        {
          kind: "answer",
          text: "",
          error: expect.stringContaining("not today"),
          lines: ["u-1"]
        }
      ]);
      expect(wire.killed()).toBe(1);
      expect(wire.methods()).not.toContain("turn/start");
    }
  );

  it("names a resumed conversation at once when its Definition is the same", () => {
    const wire = connect({ resume: "th-1" });
    wire.reply("initialize", {});
    expect(wire.reply("thread/resume", { thread: { id: "th-1" } })).toEqual([
      { kind: "conversation", id: "th-1" }
    ]);
    expect(wire.methods()).not.toContain("thread/compact/start");
  });

  it("compacts a conversation resumed on a new Definition before any input, and names it only then", () => {
    const wire = connect({ resume: "th-1", definitionChanged: true });
    wire.connection.input("hello", "u-1");
    wire.reply("initialize", {});
    expect(wire.reply("thread/resume", { thread: { id: "th-1" } })).toEqual([]);
    expect(wire.last("thread/compact/start").params).toEqual({
      threadId: "th-1"
    });
    expect(wire.methods()).not.toContain("turn/start");
    wire.reply("thread/compact/start", {});
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-c") });
    const done = wire.say("turn/completed", {
      threadId: "th-1",
      turn: turn("t-c", "completed")
    });
    expect(done).toEqual([
      { kind: "conversation", id: "th-1" },
      expect.objectContaining({ kind: "note" })
    ]);
    expect(wire.last("turn/start").params).toMatchObject({
      clientUserMessageId: "u-1"
    });
  });

  it("goes on with the Definition it had when the compaction for a new one fails, and never names the conversation", () => {
    const wire = connect({ resume: "th-1", definitionChanged: true });
    wire.connection.input("hello", "u-1");
    wire.reply("initialize", {});
    wire.reply("thread/resume", { thread: { id: "th-1" } });
    wire.reply("thread/compact/start", {});
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-c") });
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-c", "failed")
      })
    ).toEqual([
      expect.objectContaining({ kind: "log", level: "warn" }),
      {
        kind: "note",
        note: expect.objectContaining({
          text: expect.stringMatching(/keeps the one it had$/)
        })
      }
    ]);
    expect(wire.last("turn/start").params).toMatchObject({
      clientUserMessageId: "u-1"
    });
    expect(wire.killed()).toBe(0);
  });

  it("lets a compaction asked for meanwhile bring in the new Definition, rather than compacting twice", () => {
    const wire = connect({ resume: "th-1", definitionChanged: true });
    wire.connection.input("/compact", "u-1");
    wire.reply("initialize", {});
    wire.reply("thread/resume", { thread: { id: "th-1" } });
    wire.reply("thread/compact/start", {});
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-c") });
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-c", "completed")
      })
    ).toEqual([
      { kind: "line", id: "u-1", state: "completed" },
      { kind: "answer", text: "", lines: ["u-1"] },
      { kind: "conversation", id: "th-1" },
      expect.objectContaining({ kind: "note" })
    ]);
    expect(
      wire.methods().filter((m) => m === "thread/compact/start")
    ).toHaveLength(1);
  });
});

describe("a turn", () => {
  it("sends every input as a turn/start, a steer included, and completes the turn's lines before its answer", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("first", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-1") });
    wire.connection.input("and this", "u-2");
    expect(wire.methods().filter((m) => m === "turn/steer")).toEqual([]);
    // Folded: the response names the running turn.
    wire.reply("turn/start", { turn: turn("t-1") });
    expect(
      wire.say("item/started", {
        threadId: "th-1",
        turnId: "t-1",
        item: { type: "userMessage", id: "i-2", clientId: "u-2", content: [] }
      })
    ).toEqual([{ kind: "line", id: "u-2", state: "started" }]);
    wire.say("item/completed", {
      threadId: "th-1",
      turnId: "t-1",
      item: {
        type: "agentMessage",
        id: "m-1",
        text: "both done",
        phase: "final_answer"
      }
    });
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-1", "completed")
      })
    ).toEqual([
      { kind: "line", id: "u-1", state: "completed" },
      { kind: "line", id: "u-2", state: "completed" },
      { kind: "answer", text: "both done", lines: ["u-1", "u-2"] }
    ]);
  });

  it("says commentary as it completes, an answer another replaced as text, and nothing from a delta", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("go", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    const item = (id: string, text: string, phase: string) =>
      wire.say("item/completed", {
        threadId: "th-1",
        turnId: "t-1",
        item: { type: "agentMessage", id, text, phase }
      });
    expect(
      wire.say("item/agentMessage/delta", {
        threadId: "th-1",
        turnId: "t-1",
        delta: "lo"
      })
    ).toEqual([]);
    expect(item("m-1", "looking", "commentary")).toEqual([
      { kind: "text", text: "looking", key: "op-1:text:0" }
    ]);
    expect(item("m-2", "first answer", "final_answer")).toEqual([]);
    expect(item("m-3", "second answer", "final_answer")).toEqual([
      { kind: "text", text: "first answer", key: "op-1:text:1" }
    ]);
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-1", "completed")
      })
    ).toContainEqual({ kind: "answer", text: "second answer", lines: ["u-1"] });
  });

  it("says a message sent to the person mid-turn at once, logs it, and never answers with it", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("go", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    expect(
      wire.say("item/completed", {
        threadId: "th-1",
        turnId: "t-1",
        item: {
          type: "agentMessage",
          id: "call-1",
          text: "**Which branch?**",
          phase: "final_answer",
          delivery: "async"
        }
      })
    ).toEqual([
      { kind: "text", text: "**Which branch?**", key: "op-1:text:0" },
      {
        kind: "log",
        level: "info",
        message: expect.stringMatching(/not recorded as a question/)
      }
    ]);
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-1", "completed")
      })
    ).toContainEqual({ kind: "answer", text: "", lines: ["u-1"] });
  });

  it("asks what Codex's own question tool asks, as ask_user would, and never answers with it", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("go", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    const asked = (questions: unknown, id = "call-1") =>
      wire.say("item/completed", {
        threadId: "th-1",
        turnId: "t-1",
        item: {
          type: "agentMessage",
          id,
          text: "the questions, rendered",
          phase: "final_answer",
          delivery: "async",
          questions
        }
      });
    expect(
      asked([
        { title: "Which branch?", options: ["main", " ", "dev"] },
        { title: "Which remote?", options: ["origin"] },
        { title: " ", options: ["a", "b"] },
        { title: "Anything else?", options: null }
      ])
    ).toEqual([
      {
        kind: "ask",
        id: "codex:call-1",
        ask: {
          questions: [
            {
              question: "Which branch?",
              options: [{ label: "main" }, { label: "dev" }]
            },
            { question: "Which remote? (suggested: origin)" },
            { question: "Anything else?" }
          ]
        }
      }
    ]);
    // Nothing worded to ask is said instead, as a message is.
    expect(asked([{ title: "" }], "call-2")).toEqual([
      { kind: "text", text: "the questions, rendered", key: "op-1:text:0" },
      expect.objectContaining({ kind: "log" })
    ]);
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-1", "completed")
      })
    ).toContainEqual({ kind: "answer", text: "", lines: ["u-1"] });
  });

  it("ends an interrupted turn aborted, and a failed one with Codex's reason", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("one", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-1", "interrupted")
      })
    ).toContainEqual({
      kind: "answer",
      text: "",
      lines: ["u-1"],
      error: "aborted"
    });
    wire.connection.input("two", "u-2");
    wire.reply("turn/start", { turn: turn("t-2") });
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: {
          ...turn("t-2", "failed"),
          error: { message: "usage limit reached" }
        }
      })
    ).toContainEqual({
      kind: "answer",
      text: "",
      lines: ["u-2"],
      error: "usage limit reached"
    });
  });

  it("says the answer an interrupted turn had finished, rather than lose it", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("one", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    wire.say("item/completed", {
      threadId: "th-1",
      turnId: "t-1",
      item: {
        type: "agentMessage",
        id: "m",
        text: "finished",
        phase: "final_answer"
      }
    });
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-1", "interrupted")
      })
    ).toEqual([
      { kind: "text", text: "finished", key: "op-1:text:0" },
      { kind: "line", id: "u-1", state: "completed" },
      { kind: "answer", text: "", lines: ["u-1"], error: "aborted" }
    ]);
  });

  it("answers for nobody a turn Codex started itself, even one that ended while an input was on its way", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("mine", "u-1");
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-own") });
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-own", "completed")
      })
    ).toEqual([]);
    // The input's turn was another: the one that ended was Codex's own.
    expect(wire.reply("turn/start", { turn: turn("t-1") })).toEqual([
      { kind: "answer", text: "", lines: [] }
    ]);
  });

  it("gives an input folded into a turn that ended before the response its turn's answer", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("mine", "u-1");
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-1") });
    wire.say("item/completed", {
      threadId: "th-1",
      turnId: "t-1",
      item: {
        type: "agentMessage",
        id: "m",
        text: "done",
        phase: "final_answer"
      }
    });
    wire.say("turn/completed", {
      threadId: "th-1",
      turn: turn("t-1", "completed")
    });
    expect(wire.reply("turn/start", { turn: turn("t-1") })).toEqual([
      { kind: "line", id: "u-1", state: "completed" },
      { kind: "answer", text: "done", lines: ["u-1"] }
    ]);
  });
});

describe("a compaction", () => {
  // Codex compacts at once, interrupting the turn running.
  it("waits for the turn it would end, then starts its line and compacts", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("go", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    wire.connection.input("/compact", "c-1");
    expect(wire.methods()).not.toContain("thread/compact/start");
    wire.say("item/completed", {
      threadId: "th-1",
      turnId: "t-1",
      item: {
        type: "agentMessage",
        id: "m",
        text: "done",
        phase: "final_answer"
      }
    });
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-1", "completed")
      })
    ).toEqual([
      { kind: "line", id: "u-1", state: "completed" },
      { kind: "answer", text: "done", lines: ["u-1"] }
    ]);
    expect(wire.last("thread/compact/start").params).toEqual({
      threadId: "th-1"
    });
    expect(wire.reply("thread/compact/start", {})).toEqual([
      { kind: "line", id: "c-1", state: "started" }
    ]);
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-c") });
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-c", "completed")
      })
    ).toEqual([
      { kind: "line", id: "c-1", state: "completed" },
      { kind: "answer", text: "", lines: ["c-1"] }
    ]);
  });

  it("waits for an input sent before it, and takes the turn after that input's as its own", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("go", "u-1");
    wire.connection.input("/compact", "c-1");
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-1") });
    wire.reply("turn/start", { turn: turn("t-1") });
    expect(wire.methods()).not.toContain("thread/compact/start");
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-1", "completed")
      })
    ).toEqual([
      { kind: "line", id: "u-1", state: "completed" },
      { kind: "answer", text: "", lines: ["u-1"] }
    ]);
    wire.connection.input("after", "u-2");
    wire.reply("thread/compact/start", {});
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-c") });
    expect(wire.methods().filter((m) => m === "turn/start")).toHaveLength(1);
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-c", "completed")
      })
    ).toEqual([
      { kind: "line", id: "c-1", state: "completed" },
      { kind: "answer", text: "", lines: ["c-1"] }
    ]);
    expect(wire.last("turn/start").params).toMatchObject({
      clientUserMessageId: "u-2"
    });
  });

  it("goes with the run when it is stopped before it was sent", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("go", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    wire.connection.input("/compact", "c-1");
    expect(wire.connection.interrupt()).toEqual([
      { kind: "line", id: "c-1", state: "cancelled" }
    ]);
    expect(wire.last("turn/interrupt").params).toEqual({
      threadId: "th-1",
      turnId: "t-1"
    });
    expect(
      wire.say("turn/completed", {
        threadId: "th-1",
        turn: turn("t-1", "interrupted")
      })
    ).toContainEqual({
      kind: "answer",
      text: "",
      lines: ["u-1"],
      error: "aborted"
    });
    expect(wire.methods()).not.toContain("thread/compact/start");
    wire.connection.input("next", "u-2");
    expect(wire.last("turn/start").params).toMatchObject({
      clientUserMessageId: "u-2"
    });
  });
});

describe("an interrupt", () => {
  it("stops the running turn", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("go", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-1") });
    expect(wire.connection.interrupt()).toEqual([]);
    expect(wire.last("turn/interrupt").params).toEqual({
      threadId: "th-1",
      turnId: "t-1"
    });
  });

  it("stops the turn an input on its way starts, once the one it stopped has ended", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("go", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-1") });
    wire.connection.input("and this", "u-2");
    wire.connection.interrupt();
    wire.say("turn/completed", {
      threadId: "th-1",
      turn: turn("t-1", "interrupted")
    });
    wire.reply("turn/start", { turn: turn("t-2") });
    expect(
      wire.sent
        .filter((m) => m.method === "turn/interrupt")
        .map((m) => m.params)
    ).toEqual([
      { threadId: "th-1", turnId: "t-1" },
      { threadId: "th-1", turnId: "t-2" }
    ]);
  });

  it("stops every turn the inputs on their way start, though the first names the turn it stopped", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("go", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    wire.connection.input("and this", "u-2");
    wire.connection.input("and that", "u-3");
    wire.connection.interrupt();
    const [, second, third] = wire.sent.filter(
      (m) => m.method === "turn/start"
    );
    wire.read({ id: second!.id, result: { turn: turn("t-1") } });
    wire.say("turn/completed", {
      threadId: "th-1",
      turn: turn("t-1", "interrupted")
    });
    wire.read({ id: third!.id, result: { turn: turn("t-2") } });
    expect(
      wire.sent
        .filter((m) => m.method === "turn/interrupt")
        .map((m) => m.params)
    ).toEqual([
      { threadId: "th-1", turnId: "t-1" },
      { threadId: "th-1", turnId: "t-1" },
      { threadId: "th-1", turnId: "t-2" }
    ]);
  });

  it("stops a turn whose id it learns afterwards", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("go", "u-1");
    wire.connection.interrupt();
    expect(wire.methods()).not.toContain("turn/interrupt");
    wire.reply("turn/start", { turn: turn("t-1") });
    expect(wire.last("turn/interrupt").params).toEqual({
      threadId: "th-1",
      turnId: "t-1"
    });
  });

  it("cancels what it never sent, and answers for it, since no turn will", () => {
    const wire = connect();
    wire.connection.input("go", "u-1");
    expect(wire.connection.interrupt()).toEqual([
      { kind: "line", id: "u-1", state: "cancelled" },
      { kind: "answer", text: "", error: "aborted", lines: ["u-1"] }
    ]);
    started(wire);
    expect(wire.methods()).not.toContain("turn/start");
  });
});

describe("the app-server's own requests", () => {
  it("declines each, since nobody is there to answer", () => {
    const wire = connect();
    started(wire);
    expect(
      wire.read({
        id: 77,
        method: "item/commandExecution/requestApproval",
        params: {}
      })
    ).toEqual([
      expect.objectContaining({
        kind: "log",
        message: expect.stringMatching(/declined/)
      })
    ]);
    expect(wire.sent.at(-1)).toEqual({
      id: 77,
      error: {
        code: -32601,
        message: expect.stringMatching(/not answered in a harness session/)
      }
    });
  });
});

describe("agents the root starts", () => {
  /** A root turn that has started an agent in thread `th-a`. */
  function withAgent() {
    const wire = connect();
    started(wire);
    wire.connection.input("delegate", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-1") });
    wire.say("item/completed", {
      threadId: "th-1",
      turnId: "t-1",
      item: {
        type: "subAgentActivity",
        id: "a-1",
        agentPath: "researcher",
        agentThreadId: "th-a",
        kind: "started"
      }
    });
    wire.say("turn/started", { threadId: "th-a", turn: turn("t-a") });
    // A thread nobody named, such as Codex's own memory work.
    wire.say("turn/started", { threadId: "th-other", turn: turn("t-o") });
    return wire;
  }

  const interrupts = (wire: Wire) =>
    wire.sent.filter((m) => m.method === "turn/interrupt").map((m) => m.params);

  it("keeps an agent's work out of the run: no lines, no answer, no cards", () => {
    const wire = withAgent();
    expect(
      wire.say("item/started", {
        threadId: "th-a",
        turnId: "t-a",
        item: {
          type: "commandExecution",
          id: "c-a",
          command: "ls",
          status: "inProgress"
        }
      })
    ).toEqual([]);
    expect(
      wire.say("item/completed", {
        threadId: "th-a",
        turnId: "t-a",
        item: {
          type: "commandExecution",
          id: "c-a",
          command: "ls",
          status: "completed",
          exitCode: 0
        }
      })
    ).toEqual([]);
    expect(
      wire.say("item/completed", {
        threadId: "th-a",
        turnId: "t-a",
        item: {
          type: "agentMessage",
          id: "m-a",
          text: "found it",
          phase: "final_answer"
        }
      })
    ).toEqual([]);
    expect(
      wire.say("turn/completed", {
        threadId: "th-a",
        turn: turn("t-a", "completed")
      })
    ).toEqual([]);
  });

  it("stops the agent with the turn on an interrupt", () => {
    const wire = withAgent();
    wire.connection.interrupt();
    expect(interrupts(wire)).toEqual([
      { threadId: "th-1", turnId: "t-1" },
      { threadId: "th-a", turnId: "t-a" }
    ]);
  });

  it("stops an agent still working when the run ends, names it, and leaves threads it did not start", () => {
    const wire = withAgent();
    wire.say("turn/completed", {
      threadId: "th-1",
      turn: turn("t-1", "completed")
    });
    expect(wire.connection.ended()).toEqual([
      {
        kind: "note",
        note: expect.objectContaining({
          text: "Stopped researcher, still working when the run ended"
        })
      }
    ]);
    expect(interrupts(wire)).toEqual([{ threadId: "th-a", turnId: "t-a" }]);
    // Once is enough.
    expect(wire.connection.ended()).toEqual([]);
  });

  it("stops an agent whose turn starts after its run ended, or that is named only then, and not the next run's", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("delegate", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-1") });
    wire.say("item/completed", {
      threadId: "th-1",
      turnId: "t-1",
      item: {
        type: "collabAgentToolCall",
        id: "s",
        tool: "spawnAgent",
        receiverThreadIds: ["th-a"]
      }
    });
    // Running before the root names it.
    wire.say("turn/started", { threadId: "th-b", turn: turn("t-b") });
    wire.say("turn/completed", {
      threadId: "th-1",
      turn: turn("t-1", "completed")
    });
    wire.connection.ended();
    expect(interrupts(wire)).toEqual([]);
    wire.say("turn/started", { threadId: "th-a", turn: turn("t-a") }, null);
    wire.say("item/completed", {
      threadId: "th-1",
      item: {
        type: "subAgentActivity",
        id: "a-b",
        agentPath: "late",
        agentThreadId: "th-b",
        kind: "started"
      }
    });
    expect(interrupts(wire)).toEqual([
      { threadId: "th-a", turnId: "t-a" },
      { threadId: "th-b", turnId: "t-b" }
    ]);
    wire.connection.input("again", "u-2");
    wire.reply("turn/start", { turn: turn("t-2") }, "op-2");
    wire.say(
      "item/completed",
      {
        threadId: "th-1",
        turnId: "t-2",
        item: {
          type: "subAgentActivity",
          id: "a-c",
          agentThreadId: "th-c",
          kind: "started"
        }
      },
      "op-2"
    );
    wire.say("turn/started", { threadId: "th-c", turn: turn("t-c") }, "op-2");
    expect(interrupts(wire)).toHaveLength(2);
  });

  it("stops an agent that an earlier run's agent starts late, though the next run is being read", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("delegate", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-1") });
    wire.say("item/completed", {
      threadId: "th-1",
      turnId: "t-1",
      item: {
        type: "collabAgentToolCall",
        id: "s",
        tool: "spawnAgent",
        receiverThreadIds: ["th-a"]
      }
    });
    wire.say("turn/started", { threadId: "th-a", turn: turn("t-a") });
    wire.say("turn/completed", {
      threadId: "th-1",
      turn: turn("t-1", "completed")
    });
    wire.connection.ended();
    expect(interrupts(wire)).toEqual([{ threadId: "th-a", turnId: "t-a" }]);
    wire.connection.input("again", "u-2");
    wire.reply("turn/start", { turn: turn("t-2") }, "op-2");
    // The first run's agent announces agents it started before its interrupt
    // landed: one before its turn starts, one after.
    wire.say(
      "item/completed",
      {
        threadId: "th-a",
        turnId: "t-a",
        item: {
          type: "collabAgentToolCall",
          id: "s-n",
          tool: "spawnAgent",
          receiverThreadIds: ["th-n"]
        }
      },
      "op-2"
    );
    wire.say("turn/started", { threadId: "th-n", turn: turn("t-n") }, "op-2");
    wire.say("turn/started", { threadId: "th-m", turn: turn("t-m") }, "op-2");
    wire.say(
      "item/started",
      {
        threadId: "th-a",
        turnId: "t-a",
        item: {
          type: "subAgentActivity",
          id: "a-m",
          agentThreadId: "th-m",
          kind: "started"
        }
      },
      "op-2"
    );
    expect(interrupts(wire)).toEqual([
      { threadId: "th-a", turnId: "t-a" },
      { threadId: "th-n", turnId: "t-n" },
      { threadId: "th-m", turnId: "t-m" }
    ]);
  });

  it("stops an agent whose turn starts after its run was stopped", () => {
    const wire = connect();
    started(wire);
    wire.connection.input("delegate", "u-1");
    wire.reply("turn/start", { turn: turn("t-1") });
    wire.say("turn/started", { threadId: "th-1", turn: turn("t-1") });
    wire.say("item/completed", {
      threadId: "th-1",
      turnId: "t-1",
      item: {
        type: "subAgentActivity",
        id: "a-1",
        agentThreadId: "th-a",
        kind: "started"
      }
    });
    wire.connection.interrupt();
    wire.say("turn/started", { threadId: "th-a", turn: turn("t-a") });
    expect(interrupts(wire)).toEqual([
      { threadId: "th-1", turnId: "t-1" },
      { threadId: "th-a", turnId: "t-a" }
    ]);
  });

  it("leaves an agent to the run that gives it a follow-up, though its turn starts before that is said, and not to a report on one", () => {
    const wire = withAgent();
    wire.say("item/completed", {
      threadId: "th-1",
      turnId: "t-1",
      item: {
        type: "subAgentActivity",
        id: "a-b",
        agentThreadId: "th-b",
        kind: "started"
      }
    });
    wire.say("turn/completed", {
      threadId: "th-a",
      turn: turn("t-a", "completed")
    });
    wire.say("turn/completed", {
      threadId: "th-1",
      turn: turn("t-1", "completed")
    });
    wire.connection.ended();
    wire.connection.input("follow up", "u-2");
    wire.reply("turn/start", { turn: turn("t-2") }, "op-2");
    // A follow-up task, as Codex reports it.
    const interacted = {
      type: "subAgentActivity",
      id: "a-2",
      agentThreadId: "th-a",
      kind: "interacted"
    };
    wire.say(
      "item/started",
      { threadId: "th-1", turnId: "t-2", item: interacted },
      "op-2"
    );
    wire.say("turn/started", { threadId: "th-a", turn: turn("t-a2") }, "op-2");
    wire.say(
      "item/completed",
      { threadId: "th-1", turnId: "t-2", item: interacted },
      "op-2"
    );
    // How an agent of the last run is doing.
    wire.say(
      "item/completed",
      {
        threadId: "th-1",
        turnId: "t-2",
        item: {
          type: "subAgentActivity",
          id: "a-3",
          agentThreadId: "th-b",
          kind: "completed"
        }
      },
      "op-2"
    );
    wire.say("turn/started", { threadId: "th-b", turn: turn("t-b2") }, "op-2");
    expect(interrupts(wire)).toEqual([{ threadId: "th-b", turnId: "t-b2" }]);
  });

  it("leaves an agent to the run whose call gives it work, and not to one that asks after it", () => {
    const wire = withAgent();
    wire.say("turn/completed", {
      threadId: "th-1",
      turn: turn("t-1", "completed")
    });
    wire.connection.ended();
    wire.connection.input("again", "u-2");
    wire.reply("turn/start", { turn: turn("t-2") }, "op-2");
    const call = (tool: string) =>
      wire.say(
        "item/completed",
        {
          threadId: "th-1",
          turnId: "t-2",
          item: {
            type: "collabAgentToolCall",
            id: tool,
            tool,
            receiverThreadIds: ["th-a"]
          }
        },
        "op-2"
      );
    call("wait");
    wire.say("turn/started", { threadId: "th-a", turn: turn("t-a2") }, "op-2");
    call("followupTask");
    wire.say("turn/started", { threadId: "th-a", turn: turn("t-a3") }, "op-2");
    expect(
      interrupts(wire).filter(
        (i) => (i as { threadId: string }).threadId === "th-a"
      )
    ).toEqual([
      { threadId: "th-a", turnId: "t-a" },
      { threadId: "th-a", turnId: "t-a2" }
    ]);
  });

  it("tracks an agent named by a spawn call's receivers, and one an agent starts", () => {
    const wire = connect();
    started(wire);
    wire.say("item/completed", {
      threadId: "th-1",
      turnId: "t-1",
      item: {
        type: "collabAgentToolCall",
        id: "s",
        tool: "spawnAgent",
        receiverThreadIds: ["th-a"]
      }
    });
    wire.say("item/completed", {
      threadId: "th-a",
      turnId: "t-a",
      item: {
        type: "subAgentActivity",
        id: "a",
        agentThreadId: "th-b",
        agentPath: "deeper",
        kind: "started"
      }
    });
    wire.say("turn/started", { threadId: "th-b", turn: turn("t-b") });
    expect(wire.connection.ended()).toEqual([
      expect.objectContaining({
        note: expect.objectContaining({
          text: expect.stringMatching(/^Stopped deeper/)
        })
      })
    ]);
  });
});

describe("between runs", () => {
  it("still names the conversation and logs, and writes no transcript", () => {
    const wire = connect();
    wire.reply("initialize", {}, null);
    expect(
      wire.reply("thread/start", { thread: { id: "th-1" } }, null)
    ).toEqual([{ kind: "conversation", id: "th-1" }]);
    expect(
      wire.say(
        "item/completed",
        {
          threadId: "th-1",
          turnId: "",
          item: {
            type: "subAgentActivity",
            id: "a",
            agentThreadId: "th-a",
            kind: "completed"
          }
        },
        null
      )
    ).toEqual([]);
    expect(wire.say("warning", { message: "careful" }, null)).toEqual([
      { kind: "log", level: "warn", message: "Codex warning: careful" }
    ]);
  });
});

/**
 * What `npm run probe:codex -- --record` captured from the verified version,
 * read back: the connection is only as right as the app-server it was written
 * against.
 */
describe("the recorded app-server", () => {
  type Line = {
    id?: number;
    method?: string;
    result?: { thread?: { id?: string } };
    params?: {
      threadId?: string;
      item?: { type?: string; clientId?: string } & Record<string, unknown>;
    };
  };
  const runs = Object.fromEntries(
    Object.entries(capture.runs).map(([name, lines]) => [
      name,
      lines.map((line) => JSON.parse(line) as Line)
    ])
  );

  it("is the verified version's", () => {
    expect(capture.version).toBe(VERIFIED_CODEX_VERSION);
  });

  it("reads a run to the answer the fake gave", () => {
    const lines = runs.plain!;
    const input = lines.find(
      (line) => line.params?.item?.type === "userMessage"
    )!.params!.item!.clientId!;
    const wire = connect();
    wire.connection.input("hello", input);
    const signals = lines.flatMap((line) => wire.read(line));
    const thread = lines.find((line) => line.result?.thread?.id)!.result!
      .thread!.id!;
    expect(signals).toContainEqual({ kind: "conversation", id: thread });
    expect(signals.filter((signal) => signal.kind !== "log")).toEqual([
      { kind: "conversation", id: thread },
      { kind: "line", id: input, state: "started" },
      { kind: "line", id: input, state: "completed" },
      { kind: "answer", text: capture.fake.reply, lines: [input] }
    ]);
  });

  it("asks what the recorded run asked through Codex's own question tool", () => {
    const lines = runs.question!;
    const wire = connect();
    started(
      wire,
      lines.find((line) => line.params?.threadId)!.params!.threadId
    );
    const signals = lines
      .filter((line) => line.method === "item/completed")
      .flatMap((line) => wire.read(line));
    expect(signals.filter((signal) => signal.kind === "ask")).toEqual([
      {
        kind: "ask",
        id: expect.stringMatching(/^codex:call_/),
        ask: {
          questions: [
            {
              question: "PROBE-QUESTION-MARK",
              options: [{ label: "main" }, { label: "dev" }]
            },
            { question: "PROBE-QUESTION-MARK free" }
          ]
        }
      }
    ]);
  });

  it("makes a card of every item the conversation completed, but the messages it reads", () => {
    const roots = new Set(
      Object.values(runs)
        .flat()
        .map((line) => line.result?.thread?.id)
        .filter(Boolean)
    );
    const uncarded = Object.values(runs)
      .flat()
      .filter(
        (line) =>
          line.method === "item/completed" &&
          roots.has(line.params?.threadId) &&
          !["userMessage", "agentMessage"].includes(
            String(line.params?.item?.type)
          ) &&
          !itemCompletedCard(line.params!.item!)
      )
      .map((line) => line.params!.item!.type);
    expect(uncarded).toEqual([]);
  });
});
