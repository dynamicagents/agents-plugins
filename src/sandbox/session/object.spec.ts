import { describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import type { HarnessEvent } from "@dynamicagents/agents-core";
import type { LifecycleJob } from "@dynamicagents/agents-core/alarm";
import type { SessionRuns } from "@dynamicagents/agents-core/harness";
import { eventually, freshSession } from "../../../test/sandbox/do.js";
import type { CliRecord } from "../../../test/sandbox/fake-claude.js";
import { TEST_DEFINITION } from "../../../test/sandbox/definition.js";

/**
 * A session sandbox over the real `ContainerHarness`, the real daemon core,
 * the real session adapter and the real Claude Code driver, with the CLI
 * spoken by `test/sandbox/fake-claude.ts` the way the real one spoke in the
 * spikes. What only a real CLI can show is `npm run probe:claude-code`'s.
 */

type Session = Awaited<ReturnType<typeof freshSession>>;

/** The session's events once `runs` runs have ended. */
async function ended(session: Session, runs = 1): Promise<HarnessEvent[]> {
  const events = await eventually(
    () => session.events(),
    (events) => events.filter((e) => e.type === "run-end").length >= runs
  );
  expect(events.filter((e) => e.type === "run-end")).toHaveLength(runs);
  return events;
}

/** How each run ended, in order. */
const outcomes = (events: HarnessEvent[]) =>
  events.flatMap((e) => (e.type === "run-end" ? [e.outcome] : []));

const cli = async (session: Session) =>
  (await session.stub.cli()) as unknown as CliRecord;

/** Wait until the CLI is held on `name`. */
const held = (session: Session, name: string) =>
  eventually(
    () => session.stub.holding(name),
    (holding) => holding
  );

/** The events without the transcript's notes, which say what the tools did. */
const said = (events: HarnessEvent[]) =>
  events
    .filter((e) => e.type !== "note")
    .map((e) => {
      const {
        seq: _seq,
        runId: _runId,
        ...rest
      } = e as HarnessEvent & {
        runId?: string;
      };
      return rest;
    });

/** A due job as the lifecycle hands it to `onJob`, with only what it reads. */
const due = (fn: string) => ({
  job: { id: fn, fn } as LifecycleJob,
  attempt: 1
});

/** The ledger of the object `instance` is, which the backstop specs cut short. */
const ledger = (instance: unknown) => (instance as { runs: SessionRuns }).runs;

/** An entry the adapter kept: a file's piece, a removal, or its own state. */
interface Kept {
  kind: string;
  path?: string;
  offset?: number;
  data?: string;
  values?: { conversation?: string | null };
}

const kept = async (session: Session) => (await session.stub.kept()) as Kept[];

/** The conversation's file, under the home, as the adapter keeps it. */
async function conversationFile(session: Session): Promise<string> {
  const home = (await cli(session)).spawns[0]!.home;
  const [file] = await session.stub.diskFiles(
    `${home}/.claude/projects/-workspace`
  );
  return file!.slice(home.length + 1);
}

/** The object's own jobs, from the queue's table. */
const jobs = (state: DurableObjectState) =>
  state.storage.sql
    .exec<{ fn: string; time: number }>(
      "SELECT fn, time FROM cf_agents_jobs WHERE capability = 'host'"
    )
    .toArray();

describe("steering", () => {
  it("folds an input sent while a tool runs into that turn, and ends the run once", async () => {
    const session = await freshSession("steer");
    await session.submit("tool t1", "op-1");
    await held(session, "t1");
    expect(await session.submit("and this", "op-2")).toMatchObject({
      accepted: true,
      session: session.name
    });
    await eventually(
      () => session.events(),
      (events) => events.some((e) => e.type === "fold")
    );
    await session.stub.free("t1");

    const events = await ended(session);
    expect(said(events)).toEqual([
      { type: "run-start", operations: ["op-1"] },
      { type: "text", text: "working on tool t1", key: "op-1:text:0" },
      { type: "fold", operationId: "op-2" },
      {
        type: "run-end",
        operations: ["op-1", "op-2"],
        withdrawn: [],
        outcome: { status: "done", text: "answer: tool t1 + and this" }
      }
    ]);
    expect(
      events.filter((e) => e.type === "note").map((e) => e.label)
    ).toContain("Claude Code");
    const record = await cli(session);
    expect(record.spawns).toHaveLength(1);
    expect(record.turns.map((turn) => turn.lines)).toEqual([
      ["tool t1", "and this"]
    ]);
  });

  /**
   * The CLI does not fold a line written while the final text streams: it
   * answers, then runs the line as a turn of its own. The run waits for that
   * line, so the first answer is text and the second the run's.
   */
  it("keeps the run open for an input sent as the answer is written, and tells the person the first answer", async () => {
    const session = await freshSession("late");
    await session.submit("final f1", "op-1");
    await held(session, "f1");
    await session.submit("one more thing", "op-2");
    await eventually(
      () => session.events(),
      (events) => events.some((e) => e.type === "fold")
    );
    await session.stub.free("f1");

    expect(said(await ended(session))).toEqual([
      { type: "run-start", operations: ["op-1"] },
      { type: "fold", operationId: "op-2" },
      { type: "text", text: "answer: final f1", key: "op-1:answer:1" },
      {
        type: "run-end",
        operations: ["op-1", "op-2"],
        withdrawn: [],
        outcome: { status: "done", text: "answer: one more thing" }
      }
    ]);
    expect((await cli(session)).turns.map((turn) => turn.lines)).toEqual([
      ["final f1"],
      ["one more thing"]
    ]);
  });

  it("does not take a turn the CLI started on its own for the run's answer", async () => {
    const session = await freshSession("woken");
    await session.submit("woken", "op-1");
    expect(said(await ended(session))).toEqual([
      { type: "run-start", operations: ["op-1"] },
      {
        type: "run-end",
        operations: ["op-1"],
        withdrawn: [],
        outcome: { status: "done", text: "answer: woken" }
      }
    ]);
  });

  it("runs an input sent after a run ended as the next run, on the same process", async () => {
    const session = await freshSession("next");
    await session.submit("first", "op-1");
    await ended(session);
    await session.submit("second", "op-2");
    const events = await ended(session, 2);
    expect(said(events).filter((e) => e.type === "run-end")).toEqual([
      expect.objectContaining({
        outcome: { status: "done", text: "answer: first" }
      }),
      expect.objectContaining({
        outcome: { status: "done", text: "answer: second" }
      })
    ]);
    expect((await cli(session)).spawns).toHaveLength(1);
  });
});

describe("aborting", () => {
  it("stops the turn and the input queued behind it, and keeps the process", async () => {
    const session = await freshSession("abort");
    await session.submit("tool t2", "op-1");
    await held(session, "t2");
    await session.submit("never run", "op-2");
    await eventually(
      () => session.events(),
      (events) => events.some((e) => e.type === "fold")
    );
    await session.stub.abort();

    const events = await ended(session);
    expect(said(events).at(-1)).toEqual({
      type: "run-end",
      operations: ["op-1", "op-2"],
      withdrawn: [],
      outcome: { status: "unanswered", reason: "aborted" }
    });
    await eventually(
      () => cli(session),
      (record) => record.interrupts.length > 0
    );
    expect(await session.submit("tool t2", "op-1")).toMatchObject({
      accepted: false
    });

    // The next run waits for the interrupted one to wind down, on the same process.
    await session.submit("after", "op-3");
    const after = await ended(session, 2);
    expect(said(after).at(-1)).toMatchObject({
      type: "run-end",
      operations: ["op-3"],
      outcome: { status: "done", text: "answer: after" }
    });
    const record = await cli(session);
    expect(record.interrupts).toEqual([{ cancelQueued: true }]);
    expect(record.turns.map((turn) => turn.lines)).toEqual([
      ["tool t2"],
      ["after"]
    ]);
    expect(record.spawns).toHaveLength(1);
    expect(record.exits).toEqual([]);
  });

  it("marks a use, so an idle stop waits for the CLI to wind down", async () => {
    const session = await freshSession("abort-use");
    await session.submit("tool t3", "op-1");
    await held(session, "t3");
    const before = (await session.stub.stored("sandbox:last-used")) as number;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await session.stub.abort("op-1");
    expect(await session.stub.stored("sandbox:last-used")).toBeGreaterThan(
      before
    );
  });

  it("refuses an input whose abort came first", async () => {
    const session = await freshSession("abort-first");
    await session.submit("first", "op-1");
    const before = await ended(session);
    await session.stub.abort("op-2");
    expect(await session.submit("too late", "op-2")).toMatchObject({
      accepted: false
    });
    expect(await session.events()).toEqual(before);
  });

  it("ends a run whose CLI died with what it wrote last, and resumes it for the next", async () => {
    const session = await freshSession("crash");
    await session.submit("first", "op-1");
    await ended(session);
    await session.submit("crash", "op-2");
    const events = await ended(session, 2);
    expect(said(events).at(-1)).toMatchObject({
      type: "run-end",
      outcome: {
        status: "unanswered",
        reason: expect.stringMatching(/the CLI exited 1 mid-run: boom/)
      }
    });

    await session.submit("again", "op-3");
    expect(said(await ended(session, 3)).at(-1)).toMatchObject({
      outcome: { status: "done", text: "answer: again" }
    });
    const record = await cli(session);
    expect(record.spawns).toHaveLength(2);
    expect(record.spawns[1]!.argv).toContain("--resume");
  });
});

describe("the Definition and memory", () => {
  it("renders the Definition and memory into the home, and commits what the run changed on the version it saw", async () => {
    const session = await freshSession("definition");
    await session.identity.configure({
      memory: [
        { path: "notes.md", content: "old", writtenAt: 100, writtenBy: "x" },
        { path: "gone.md", content: "bye", writtenAt: 200, writtenBy: "x" }
      ]
    });
    await session.submit("remember notes.md new", "op-1");
    await ended(session);
    await session.submit("forget gone.md", "op-2");
    expect(outcomes(await ended(session, 2))).toEqual([
      { status: "done", text: "answer: remember notes.md new" },
      { status: "done", text: "answer: forget gone.md" }
    ]);

    const record = await cli(session);
    const argv = record.spawns[0]!.argv;
    expect(argv.slice(0, 2)).toEqual(["claude", "-p"]);
    expect(argv).toEqual(
      expect.arrayContaining([
        "--system-prompt-snapshot",
        "off",
        "--append-system-prompt-file",
        "--mcp-config"
      ])
    );
    expect(record.turns[0]).toMatchObject({
      soul: "be brief",
      servers: ["docs", "harness"],
      skills: ["greet/SKILL.md"],
      memory: { "notes.md": "old", "gone.md": "bye" }
    });

    const commits = (await session.identity.logged("commits")) as {
      session: string;
      writes: unknown[];
    }[];
    expect(commits).toEqual([
      {
        session: session.name,
        writes: [
          {
            path: "notes.md",
            content: "new",
            writtenAt: expect.any(Number),
            basedOn: 100
          }
        ]
      },
      {
        session: session.name,
        writes: [
          {
            path: "gone.md",
            content: null,
            writtenAt: expect.any(Number),
            basedOn: 200
          }
        ]
      }
    ]);
    expect(
      ((await session.identity.memory()) ?? []).map((file) => [
        file.path,
        file.content
      ])
    ).toEqual([["notes.md", "new"]]);
  });

  it("respawns for a new Definition version, resuming the conversation with the new soul, servers and skills", async () => {
    const session = await freshSession("version");
    await session.submit("first", "op-1");
    await ended(session);
    await session.identity.configure({
      version: "v2",
      definition: {
        ...TEST_DEFINITION,
        soul: "be thorough",
        skills: [],
        mcpServers: []
      }
    });
    await session.submit("second", "op-2");
    await ended(session, 2);
    await session.submit("third", "op-3");
    expect(outcomes(await ended(session, 3))).toEqual([
      { status: "done", text: "answer: first" },
      { status: "done", text: "answer: second" },
      { status: "done", text: "answer: third" }
    ]);

    const record = await cli(session);
    expect(record.turns.map((turn) => turn.lines)).toEqual([
      ["first"],
      ["second"],
      ["third"]
    ]);
    expect(record.spawns).toHaveLength(2);
    const resumed = record.spawns[1]!.argv;
    expect(resumed[resumed.indexOf("--resume") + 1]).toBeTruthy();
    expect(record.turns[1]).toMatchObject({
      soul: "be thorough",
      servers: ["harness"],
      skills: [],
      history: 2
    });
    // A version it holds is not handed over again.
    expect(await session.identity.logged("snapshots")).toEqual([
      null,
      "v1",
      "v2"
    ]);
  });

  it("runs a person's /compact as any run, on the Definition it pulls", async () => {
    const session = await freshSession("person-compact");
    await session.submit("first", "op-1");
    await ended(session);
    await session.identity.configure({
      version: "v2",
      definition: { ...TEST_DEFINITION, soul: "be thorough" }
    });
    await session.submit("/compact", "op-2");
    expect(outcomes(await ended(session, 2)).at(-1)).toEqual({
      status: "done",
      text: ""
    });
    const record = await cli(session);
    expect(record.compactions).toEqual([{ instructions: "keep the plan" }]);
    expect(record.spawns).toHaveLength(2);
    expect(record.spawns[1]!.argv).toContain("--resume");
  });

  it("turns memory off in the CLI's settings when the agent keeps none, and commits nothing", async () => {
    const session = await freshSession("memory-off");
    await session.identity.configure({ memory: null });
    await session.submit("remember notes.md new", "op-1");
    expect(outcomes(await ended(session))).toEqual([
      { status: "done", text: "answer: remember notes.md new" }
    ]);
    const home = (await cli(session)).spawns[0]!.home;
    expect(
      JSON.parse(
        (await session.stub.diskFile(`${home}/.claude/settings.json`))!
      )
    ).toMatchObject({ autoMemoryEnabled: false });
    expect((await cli(session)).turns[0]!.memory).toBeNull();
    expect(await session.identity.logged("commits")).toEqual([]);
  });
});

describe("a new container", () => {
  it("restores the conversation the sandbox kept, and resumes it", async () => {
    const session = await freshSession("restart");
    await session.submit("first", "op-1");
    await ended(session);
    await session.stub.crash();
    await session.submit("second", "op-2");
    expect(said(await ended(session, 2)).at(-1)).toMatchObject({
      outcome: { status: "done", text: "answer: second" }
    });

    const record = await cli(session);
    expect((await session.stub.fake()).starts).toBe(2);
    expect(record.spawns).toHaveLength(2);
    const first = record.spawns[0]!;
    const conversation = (
      await session.stub.diskFiles(`${first.home}/.claude/projects`)
    ).map((path) => path.split("/").at(-1));
    expect(conversation).toHaveLength(1);
    expect(record.spawns[1]!.argv).toEqual(
      expect.arrayContaining([
        "--resume",
        conversation[0]!.replace(".jsonl", "")
      ])
    );
    expect(record.turns[1]).toMatchObject({ lines: ["second"], history: 2 });
  });

  it("starts a new conversation once the CLI cannot resume the one kept, and says why", async () => {
    const session = await freshSession("unresumable");
    await session.submit("lose", "op-1");
    await ended(session);
    await session.stub.crash();
    await session.submit("second", "op-2");
    expect(said(await ended(session, 2)).at(-1)).toMatchObject({
      outcome: {
        status: "unanswered",
        reason: expect.stringMatching(
          /^the CLI could not resume its conversation, so the next run starts a new one: error_during_execution: No conversation found/
        )
      }
    });

    // Forgotten in what the sandbox keeps too, so a new container starts fresh.
    await session.stub.crash();
    await session.submit("third", "op-3");
    expect(said(await ended(session, 3)).at(-1)).toMatchObject({
      outcome: { status: "done", text: "answer: third" }
    });
    const record = await cli(session);
    expect(record.spawns).toHaveLength(3);
    expect(record.spawns[1]!.argv).toContain("--resume");
    expect(record.spawns[2]!.argv).not.toContain("--resume");
  });

  it("keeps a conversation only after the file that holds it", async () => {
    const session = await freshSession("kept-order");
    await session.submit("first", "op-1");
    await ended(session);
    const entries = await kept(session);
    const state = entries.findIndex((e) => e.kind === "state");
    const id = entries[state]!.values!.conversation;
    const file = entries.findIndex(
      (e) =>
        e.kind === "file" &&
        e.path === `.claude/projects/-workspace/${id}.jsonl`
    );
    expect(file).toBeGreaterThanOrEqual(0);
    expect(file).toBeLessThan(state);
  });

  it("ships what a file gained while it was read, and never the whole file again", async () => {
    const session = await freshSession("mirror-race");
    await session.submit("first", "op-1");
    await ended(session);
    const path = await conversationFile(session);
    // The CLI writes between the mirror's look at the file and its read.
    await session.stub.growNextRead(path, `${JSON.stringify({ type: "x" })}\n`);
    await session.submit("second", "op-2");
    await ended(session, 2);
    // A compaction leaves the file as it was: the mirror's next look sees
    // only its time, which the late write moved.
    await runInDurableObject(session.stub, (instance) =>
      instance.onJob(due("session:compact"))
    );
    await eventually(
      () => cli(session),
      (record) => record.compactions.length > 0
    );
    await session.submit("third", "op-3");
    await ended(session, 3);

    const pieces = (await kept(session)).filter(
      (e) => e.kind === "file" && e.path === path
    );
    expect(pieces.filter((e) => e.offset === 0)).toHaveLength(1);
    let rebuilt = new Uint8Array();
    for (const piece of pieces) {
      const data = Uint8Array.from(atob(piece.data!), (c) => c.charCodeAt(0));
      const next = new Uint8Array(piece.offset! + data.length);
      next.set(rebuilt.subarray(0, piece.offset!));
      next.set(data, piece.offset!);
      rebuilt = next;
    }
    const home = (await cli(session)).spawns[0]!.home;
    expect(new TextDecoder().decode(rebuilt)).toBe(
      await session.stub.diskFile(`${home}/${path}`)
    );
  });

  it("restores a rewritten state file whole, and not one the CLI removed", async () => {
    const session = await freshSession("rewrite");
    const inputs = [
      "keep notes.json aaaa",
      "keep gone.json x",
      // Longer, with nothing of what was kept: not an append.
      "keep notes.json bbbbbbbb",
      "drop gone.json"
    ];
    for (const [i, input] of inputs.entries()) {
      await session.submit(input, `op-${i + 1}`);
      await ended(session, i + 1);
    }
    await session.stub.crash();
    await session.submit("third", "op-5");
    await ended(session, 5);

    const home = (await cli(session)).spawns[0]!.home;
    expect(
      await session.stub.diskFile(`${home}/.claude/projects/notes.json`)
    ).toBe("bbbbbbbb");
    expect(
      await session.stub.diskFiles(`${home}/.claude/projects`)
    ).not.toContain(`${home}/.claude/projects/gone.json`);
  });
});

describe("the backstop", () => {
  it("starts a run left queued behind one whose end was cut short", async () => {
    const session = await freshSession("cut");
    await session.submit("tool t8", "op-1");
    await held(session, "t8");
    const first = await runInDurableObject(session.stub, (instance) => {
      const runs = ledger(instance);
      const runId = runs.busy()!.runId;
      runs.beginEnd(runId, { status: "unanswered", reason: "cut" });
      return runId;
    });
    // Queued behind the ending run, which then ends with nothing to start it.
    await session.submit("second", "op-2");
    await runInDurableObject(session.stub, (instance) => {
      ledger(instance).finishEnd(first);
    });
    const before = (await kept(session)).length;
    await session.stub.free("t8");
    // The CLI's turn is over once the adapter kept what it wrote.
    await eventually(
      () => kept(session),
      (entries) => entries.length > before
    );

    await runInDurableObject(session.stub, (instance) =>
      instance.onJob(due("session:sync"))
    );
    expect(outcomes(await ended(session, 2))).toEqual([
      { status: "unanswered", reason: "cut" },
      { status: "done", text: "answer: second" }
    ]);
  });
});

describe("asking", () => {
  it("records an ask in the running run, and refuses one with no run", async () => {
    const session = await freshSession("ask");
    const ask = { questions: [{ question: "which branch?" }] };
    expect(await session.stub.ask("ask-0", ask)).toEqual({
      asked: false,
      reason: "no run is in progress to ask from"
    });
    await session.submit("tool t5", "op-1");
    await held(session, "t5");
    expect(await session.stub.ask("ask-1", ask)).toEqual({ asked: true });
    expect(await session.stub.ask("ask-1", ask)).toEqual({ asked: true });
    await session.stub.free("t5");
    const asks = said(await ended(session)).filter((e) => e.type === "ask");
    expect(asks).toEqual([{ type: "ask", askId: "ask-1", ask }]);
  });
});

describe("the push", () => {
  it("leaves the events a failed push did not deliver for its job, which delivers them in order", async () => {
    const session = await freshSession("push");
    await session.identity.failPushes(1_000);
    await session.submit("first", "op-1");
    const events = await ended(session);
    expect(await session.pushed()).toEqual([]);
    expect(
      (await runInDurableObject(session.stub, (_, state) => jobs(state))).map(
        (job) => job.fn
      )
    ).toContain("session:push");

    await session.identity.failPushes(0);
    await runInDurableObject(session.stub, (instance) =>
      instance.onJob(due("session:push"))
    );
    expect((await session.pushed()).map((e) => e.seq)).toEqual(
      events.map((e) => e.seq)
    );
  });
});

describe("compaction", () => {
  it("compacts a quiet conversation with the deployment's instructions, adding no events", async () => {
    const session = await freshSession("compact");
    expect(await session.stub.compact()).toEqual({
      compacted: false,
      reason: "there is nothing to compact"
    });
    await session.submit("tool t7", "op-1");
    await held(session, "t7");
    expect(await session.stub.compact()).toEqual({
      compacted: false,
      reason: "a run is in progress"
    });
    await session.stub.free("t7");
    const before = await ended(session);

    const scheduled = await runInDurableObject(session.stub, (_, state) =>
      jobs(state)
    );
    expect(
      scheduled.find((job) => job.fn === "session:compact")?.time
    ).toBeGreaterThan(Date.now() + 50_000);
    await runInDurableObject(session.stub, (instance) =>
      instance.onJob(due("session:compact"))
    );
    const record = await eventually(
      () => cli(session),
      (record) => record.compactions.length > 0
    );
    expect(record.compactions).toEqual([{ instructions: "keep the plan" }]);
    expect(await session.events()).toEqual(before);

    // The next run is unaffected by the compaction before it.
    await session.submit("after", "op-2");
    expect(said(await ended(session, 2)).at(-1)).toMatchObject({
      outcome: { status: "done", text: "answer: after" }
    });
  });
});

describe("scope", () => {
  it("refuses a context this sandbox is not the session of, and another after the first", async () => {
    const session = await freshSession("scope");
    const input = { parts: [{ type: "text" as const, text: "hi" }] };
    for (const [contextId, reportTo] of [
      ["context:other", session.reportTo],
      // Another step agent of the same caller: its sessions are its own.
      [session.contextId, { ...session.reportTo, binding: "ANOTHER_IDENTITY" }]
    ] as const) {
      await runInDurableObject(session.stub, async (instance) => {
        await expect(
          instance.submit(contextId, input, { operationId: "op-1", reportTo })
        ).rejects.toThrow(/is not the session of context/);
      });
    }
    await session.submit("hi", "op-1");
    await ended(session);
    for (const reportTo of [
      { ...session.reportTo, name: "someone-else" },
      { ...session.reportTo, binding: "ANOTHER_IDENTITY" }
    ]) {
      await runInDurableObject(session.stub, async (instance) => {
        await expect(
          instance.submit(session.contextId, input, {
            operationId: "op-2",
            reportTo
          })
        ).rejects.toThrow(/runs context/);
      });
    }
  });

  it("keeps the runs and the scope through a reclaim, and starts a fresh conversation", async () => {
    const session = await freshSession("reclaim");
    await session.submit("first", "op-1");
    const before = await ended(session);
    // What a start restores from: a checkout's backup, and the disk's snapshot.
    await runInDurableObject(session.stub, async (_, state) => {
      state.storage.sql.exec(
        "INSERT INTO sandbox_checkouts (dir, kind, repo, backup, noted_at) VALUES ('/workspace/r', 'repo', 'o/r', '{}', 0)"
      );
      await state.storage.put("container-harness:workspace", { key: "k" });
    });
    expect(await session.stub.reclaimIfIdle(0)).toMatchObject({
      reclaimed: true
    });
    expect(await session.events()).toEqual(before);
    expect(
      await runInDurableObject(session.stub, async (_, state) => ({
        checkouts: state.storage.sql
          .exec("SELECT dir FROM sandbox_checkouts")
          .toArray(),
        snapshot: await state.storage.get("container-harness:workspace")
      }))
    ).toEqual({ checkouts: [], snapshot: undefined });

    await session.submit("second", "op-2");
    const after = await ended(session, 2);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after[before.length]!.seq).toBe(before.at(-1)!.seq + 1);
    const record = await cli(session);
    expect(record.spawns).toHaveLength(2);
    expect(record.spawns[1]!.argv).not.toContain("--resume");
  });
});
