import { describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import type { HarnessEvent } from "@dynamicagents/agents-core";
import type { LifecycleJob } from "@dynamicagents/agents-core/alarm";
import type { SessionRuns } from "@dynamicagents/agents-core/harness";
import {
  eventually,
  freshSession,
  type TestCli
} from "../../../test/sandbox/do.js";
import type { CliRecord } from "../../../test/sandbox/fake-cli.js";
import { TEST_DEFINITION } from "../../../test/sandbox/definition.js";
import { CODEX_COMPACT_PROMPT } from "../../codex/daemon/index.js";

/**
 * A session sandbox over the real `ContainerHarness`, the real daemon core,
 * the real session adapter and each CLI's real driver, with the CLI spoken by
 * its fake in `test/sandbox/` the way the real one spoke in the spikes. What
 * only a real CLI can show is its probe's: `npm run probe:claude-code` and
 * `npm run probe:codex`.
 */

type Session = Awaited<ReturnType<typeof freshSession>>;

/** What differs between the CLIs, for the specs both run. */
interface Cli {
  cli: TestCli;
  /** What its transcript's notes say wrote them. */
  label: string;
  /** Where it keeps its conversations, under the home. */
  stateDir: string;
  /** A memory file's path, as its model writes one. */
  memory: (name: string) => string;
  /** The compaction a session with the test config asks for. */
  compaction: { instructions: string };
  /** How long after a run an idle conversation compacts: five minutes before its prompt cache lapses. */
  compactAfterMs: number;
  /** What one abort sends it. */
  interrupt: CliRecord["interrupts"][number];
  /** A file of its home, and text it holds with memory off. */
  memoryOff: { path: string; holds: string };
  /** How it was launched. */
  launched: (spawn: CliRecord["spawns"][number]) => void;
}

const CLAUDE: Cli = {
  cli: "claude-code",
  label: "Claude Code",
  stateDir: ".claude/projects",
  memory: (name) => name,
  compaction: { instructions: "keep the plan" },
  compactAfterMs: 55 * 60_000,
  interrupt: { cancelQueued: true },
  memoryOff: {
    path: ".claude/settings.json",
    holds: '"autoMemoryEnabled":false'
  },
  launched: (spawn) => {
    expect(spawn.argv.slice(0, 2)).toEqual(["claude", "-p"]);
    expect(spawn.argv).toEqual(
      expect.arrayContaining([
        "--system-prompt-snapshot",
        "off",
        "--append-system-prompt-file",
        "--mcp-config"
      ])
    );
  }
};

const CODEX: Cli = {
  cli: "codex",
  label: "Codex",
  stateDir: ".codex/sessions",
  memory: (name) => `extensions/ad_hoc/notes/${name}`,
  compaction: { instructions: `${CODEX_COMPACT_PROMPT}\n\nkeep the plan` },
  compactAfterMs: 25 * 60_000,
  interrupt: {},
  memoryOff: { path: ".codex/config.toml", holds: "memories = false" },
  launched: (spawn) => {
    expect(spawn.argv).toEqual(["codex", "app-server"]);
    expect(spawn.env.CODEX_HOME).toBe(`${spawn.home}/.codex`);
  }
};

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
  values?: { conversation?: string | null; definition?: string | null };
}

const kept = async (session: Session) => (await session.stub.kept()) as Kept[];

/** The conversation's file, under the home, as the adapter keeps it. */
async function conversationFile(session: Session, h: Cli): Promise<string> {
  const home = (await cli(session)).spawns[0]!.home;
  const files = await session.stub.diskFiles(`${home}/${h.stateDir}`);
  const [file] = files.filter((path) => path.endsWith(".jsonl"));
  return file!.slice(home.length + 1);
}

/** The notes on the transcript, by their text. */
const notes = (events: HarnessEvent[]) =>
  events.flatMap((e) => (e.type === "note" ? [e.text] : []));

/** The object's own jobs, from the queue's table. */
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** When the session's job `fn` is next due. */
const jobAt = (session: Session, fn: string) =>
  runInDurableObject(
    session.stub,
    (_, state) => jobs(state).find((job) => job.fn === fn)?.time
  );
const compactAt = (session: Session) => jobAt(session, "session:compact");
const reclaimAt = (session: Session) => jobAt(session, "session:reclaim");

/** When the session last saw the CLI reach its model. */
const cacheUsed = (session: Session, at: number) =>
  runInDurableObject(session.stub, (_, state) =>
    state.storage.kv.put("session:cache-used", at)
  );

/** The sandbox's last use, as its base records it. */
const lastUsed = (session: Session, at: number) =>
  runInDurableObject(session.stub, (_, state) =>
    state.storage.put("sandbox:last-used", at)
  );

const jobs = (state: DurableObjectState) =>
  state.storage.sql
    .exec<{ fn: string; time: number }>(
      "SELECT fn, time FROM cf_agents_jobs WHERE capability = 'host'"
    )
    .toArray();

describe.each([CLAUDE, CODEX])("$label", (h) => {
  describe("steering", () => {
    it("folds an input sent while a tool runs into that turn, and ends the run once", async () => {
      const session = await freshSession("steer", h.cli);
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
      ).toContain(h.label);
      const record = await cli(session);
      expect(record.spawns).toHaveLength(1);
      expect(record.turns.map((turn) => turn.lines)).toEqual([
        ["tool t1", "and this"]
      ]);
    });

    it("does not take a turn the CLI started on its own for the run's answer", async () => {
      const session = await freshSession("woken", h.cli);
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
      const session = await freshSession("next", h.cli);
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
      const session = await freshSession("abort", h.cli);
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
      expect(record.interrupts).toEqual([h.interrupt]);
      expect(record.turns.map((turn) => turn.lines)).toEqual([
        ["tool t2"],
        ["after"]
      ]);
      expect(record.spawns).toHaveLength(1);
      expect(record.exits).toEqual([]);
    });

    it("marks a use, so an idle stop waits for the CLI to wind down", async () => {
      const session = await freshSession("abort-use", h.cli);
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
      const session = await freshSession("abort-first", h.cli);
      await session.submit("first", "op-1");
      const before = await ended(session);
      await session.stub.abort("op-2");
      expect(await session.submit("too late", "op-2")).toMatchObject({
        accepted: false
      });
      expect(await session.events()).toEqual(before);
    });

    it("ends a run whose CLI died with what it wrote last, and resumes it for the next", async () => {
      const session = await freshSession("crash", h.cli);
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
      expect(record.spawns[1]!.resumed).toBeTruthy();
    });
  });

  describe("the Definition and memory", () => {
    it("renders the Definition and memory into the home, and commits what the run changed on the version it saw", async () => {
      const session = await freshSession("definition", h.cli);
      const notesFile = h.memory("notes.md");
      const goneFile = h.memory("gone.md");
      await session.identity.configure({
        memory: [
          { path: notesFile, content: "old", writtenAt: 100, writtenBy: "x" },
          { path: goneFile, content: "bye", writtenAt: 200, writtenBy: "x" }
        ]
      });
      await session.submit(`remember ${notesFile} new`, "op-1");
      await ended(session);
      await session.submit(`forget ${goneFile}`, "op-2");
      expect(outcomes(await ended(session, 2))).toEqual([
        { status: "done", text: `answer: remember ${notesFile} new` },
        { status: "done", text: `answer: forget ${goneFile}` }
      ]);

      const record = await cli(session);
      h.launched(record.spawns[0]!);
      expect(record.turns[0]).toMatchObject({
        soul: "be brief",
        servers: ["docs", "harness"],
        skills: ["greet/SKILL.md"],
        memory: { [notesFile]: "old", [goneFile]: "bye" }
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
              path: notesFile,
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
              path: goneFile,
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
      ).toEqual([[notesFile, "new"]]);
    });

    it("respawns for a new Definition version, resuming the conversation with the new soul, servers and skills", async () => {
      const session = await freshSession("version", h.cli);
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
      expect(record.spawns[1]!.resumed).toBeTruthy();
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
      const session = await freshSession("person-compact", h.cli);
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
      expect(record.compactions).toEqual([h.compaction]);
      expect(record.spawns).toHaveLength(2);
      expect(record.spawns[1]!.resumed).toBeTruthy();
    });

    it("turns memory off in the CLI's settings when the agent keeps none, and commits nothing", async () => {
      const session = await freshSession("memory-off", h.cli);
      await session.identity.configure({ memory: null });
      const file = h.memory("notes.md");
      await session.submit(`remember ${file} new`, "op-1");
      expect(outcomes(await ended(session))).toEqual([
        { status: "done", text: `answer: remember ${file} new` }
      ]);
      const home = (await cli(session)).spawns[0]!.home;
      expect(
        await session.stub.diskFile(`${home}/${h.memoryOff.path}`)
      ).toContain(h.memoryOff.holds);
      expect((await cli(session)).turns[0]!.memory).toBeNull();
      expect(await session.identity.logged("commits")).toEqual([]);
    });
  });

  describe("a new container", () => {
    it("restores the conversation the sandbox kept, and resumes it", async () => {
      const session = await freshSession("restart", h.cli);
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
        await session.stub.diskFiles(`${first.home}/${h.stateDir}`)
      ).map((path) => path.split("/").at(-1));
      expect(conversation).toHaveLength(1);
      expect(record.spawns[1]!.resumed).toBe(
        conversation[0]!.replace(".jsonl", "")
      );
      expect(record.turns[1]).toMatchObject({ lines: ["second"], history: 2 });
    });

    it("keeps a conversation only after the file that holds it", async () => {
      const session = await freshSession("kept-order", h.cli);
      await session.submit("first", "op-1");
      await ended(session);
      const entries = await kept(session);
      const state = entries.findIndex((e) => e.kind === "state");
      const id = entries[state]!.values!.conversation;
      const file = entries.findIndex(
        (e) =>
          e.kind === "file" &&
          e.path!.startsWith(`${h.stateDir}/`) &&
          e.path!.endsWith(`/${id}.jsonl`)
      );
      expect(file).toBeGreaterThanOrEqual(0);
      expect(file).toBeLessThan(state);
    });

    it("ships what a file gained while it was read, and never the whole file again", async () => {
      const session = await freshSession("mirror-race", h.cli);
      await session.submit("first", "op-1");
      await ended(session);
      const path = await conversationFile(session, h);
      // The CLI writes between the mirror's look at the file and its read.
      await session.stub.growNextRead(
        path,
        `${JSON.stringify({ type: "x" })}\n`
      );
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
      const session = await freshSession("rewrite", h.cli);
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
        await session.stub.diskFile(`${home}/${h.stateDir}/notes.json`)
      ).toBe("bbbbbbbb");
      expect(
        await session.stub.diskFiles(`${home}/${h.stateDir}`)
      ).not.toContain(`${home}/${h.stateDir}/gone.json`);
    });
  });

  describe("the backstop", () => {
    it("starts a run left queued behind one whose end was cut short", async () => {
      const session = await freshSession("cut", h.cli);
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
      const session = await freshSession("ask", h.cli);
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
      const session = await freshSession("push", h.cli);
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
      const session = await freshSession("compact", h.cli);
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
      const at = scheduled.find((job) => job.fn === "session:compact")?.time;
      expect(at).toBeGreaterThan(Date.now() + h.compactAfterMs - 60_000);
      expect(at).toBeLessThanOrEqual(Date.now() + h.compactAfterMs);
      await runInDurableObject(session.stub, (instance) =>
        instance.onJob(due("session:compact"))
      );
      const record = await eventually(
        () => cli(session),
        (record) => record.compactions.length > 0
      );
      expect(record.compactions).toEqual([h.compaction]);
      expect(await session.events()).toEqual(before);

      // The next run is unaffected by the compaction before it.
      await session.submit("after", "op-2");
      expect(said(await ended(session, 2)).at(-1)).toMatchObject({
        outcome: { status: "done", text: "answer: after" }
      });
    });

    it("never compacts while a run is open, and a later run's end moves the compaction", async () => {
      const session = await freshSession("compact-open", h.cli);
      await session.submit("first", "op-1");
      await ended(session);
      const first = await compactAt(session);
      await session.submit("tool t8", "op-2");
      await held(session, "t8");
      await runInDurableObject(session.stub, (instance) =>
        instance.onJob(due("session:compact"))
      );
      await session.stub.free("t8");
      await ended(session, 2);
      expect((await cli(session)).compactions).toEqual([]);
      expect(await compactAt(session)).toBeGreaterThanOrEqual(first!);
    });

    it("drops the idle compaction once one is asked for, which it would only repeat", async () => {
      const session = await freshSession("compact-asked", h.cli);
      await session.submit("first", "op-1");
      await ended(session);
      expect(await compactAt(session)).toBeDefined();
      expect(await session.stub.compact()).toEqual({ compacted: true });
      expect(await compactAt(session)).toBeUndefined();
    });

    it("counts from the CLI's last model call, and sets none once its cache has lapsed", async () => {
      const session = await freshSession("compact-anchor", h.cli);
      await session.submit("tool t10", "op-1");
      await held(session, "t10");
      const used = Date.now() - 10 * 60_000;
      await cacheUsed(session, used);
      await session.stub.abort();
      await ended(session);
      const at = await compactAt(session);
      expect(at).toBeGreaterThanOrEqual(used + h.compactAfterMs);
      expect(at).toBeLessThan(used + h.compactAfterMs + 60_000);

      const lapsed = await freshSession("compact-lapsed", h.cli);
      await lapsed.submit("tool t11", "op-1");
      await held(lapsed, "t11");
      await cacheUsed(lapsed, Date.now() - 2 * HOUR);
      await lapsed.stub.abort();
      await ended(lapsed);
      // A compaction due in the past would run at once.
      expect(await compactAt(lapsed)).toBeUndefined();
      expect((await cli(lapsed)).compactions).toEqual([]);
    });
  });

  describe("reclaim", () => {
    it("reclaims itself a week after its last use, keeping the ledger", async () => {
      const session = await freshSession("self-reclaim", h.cli);
      await session.submit("first", "op-1");
      const before = await ended(session);
      const at = await reclaimAt(session);
      expect(at).toBeGreaterThan(Date.now() + WEEK - 60_000);
      expect(at).toBeLessThanOrEqual(Date.now() + WEEK);

      await lastUsed(session, Date.now() - WEEK - 1);
      await runInDurableObject(session.stub, (instance) =>
        instance.onJob(due("session:reclaim"))
      );
      expect(await session.events()).toEqual(before);
      await session.submit("second", "op-2");
      await ended(session, 2);
      const record = await cli(session);
      expect(record.spawns).toHaveLength(2);
      expect(record.spawns[1]!.resumed).toBeUndefined();
    });

    it("waits a week from a use since, such as an idle compaction", async () => {
      const session = await freshSession("reclaim-later", h.cli);
      await session.submit("first", "op-1");
      await ended(session);
      await lastUsed(session, Date.now() - DAY);
      await runInDurableObject(session.stub, (instance) =>
        instance.onJob(due("session:reclaim"))
      );
      const at = await reclaimAt(session);
      expect(at).toBeGreaterThan(Date.now() + WEEK - DAY - 60_000);
      expect(at).toBeLessThanOrEqual(Date.now() + WEEK - DAY);
      await session.submit("second", "op-2");
      await ended(session, 2);
      expect((await cli(session)).spawns).toHaveLength(1);
    });

    it("asks again an hour later when something other than a run held it, even once that hold has gone", async () => {
      const session = await freshSession("reclaim-held", h.cli);
      await session.submit("first", "op-1");
      await ended(session);
      await lastUsed(session, Date.now() - WEEK - 1);
      await runInDurableObject(session.stub, async (instance) => {
        let asked = 0;
        (
          instance as unknown as { busyReason(): Promise<string | undefined> }
        ).busyReason = async () =>
          asked++ === 0 ? "a sign-in is open" : undefined;
        await instance.onJob(due("session:reclaim"));
      });
      const at = await reclaimAt(session);
      expect(at).toBeGreaterThan(Date.now() + HOUR - 60_000);
      expect(at).toBeLessThanOrEqual(Date.now() + HOUR);
      expect((await cli(session)).spawns).toHaveLength(1);
    });

    it("is not reclaimed while a run is open, and the run's end sets it again", async () => {
      const session = await freshSession("reclaim-open", h.cli);
      await session.submit("first", "op-1");
      await ended(session);
      await session.submit("tool t9", "op-2");
      await held(session, "t9");
      await lastUsed(session, Date.now() - WEEK - 1);
      await runInDurableObject(session.stub, (instance) =>
        instance.onJob(due("session:reclaim"))
      );
      await session.stub.free("t9");
      expect(said(await ended(session, 2)).at(-1)).toMatchObject({
        outcome: { status: "done" }
      });
      expect((await cli(session)).spawns).toHaveLength(1);
      expect(await reclaimAt(session)).toBeGreaterThan(
        Date.now() + WEEK - 60_000
      );
    });
  });

  describe("scope", () => {
    it("refuses a context this sandbox is not the session of, and another after the first", async () => {
      const session = await freshSession("scope", h.cli);
      const input = { parts: [{ type: "text" as const, text: "hi" }] };
      for (const [contextId, reportTo] of [
        ["context:other", session.reportTo],
        // Another step agent of the same caller: its sessions are its own.
        [
          session.contextId,
          { ...session.reportTo, binding: "ANOTHER_IDENTITY" }
        ]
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
      const session = await freshSession("reclaim", h.cli);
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
      expect(record.spawns[1]!.resumed).toBeUndefined();
    });
  });
});

describe("only Claude Code", () => {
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
});

describe("only Codex", () => {
  /**
   * Codex's own question tool returns at once, as `ask_user` does, and the
   * turn goes on: what it asked is the run's ask, recorded once.
   */
  it("records what Codex's own question tool asks as the run's ask, and says its mid-turn message", async () => {
    const session = await freshSession("codex-asks", "codex");
    await session.submit("question", "op-1");
    expect(said(await ended(session))).toEqual([
      { type: "run-start", operations: ["op-1"] },
      {
        type: "ask",
        askId: expect.stringMatching(/^codex:call-/),
        ask: {
          questions: [
            {
              question: "Which branch?",
              options: [{ label: "main" }, { label: "dev" }]
            },
            { question: "Anything else?" }
          ]
        }
      },
      {
        type: "run-end",
        operations: ["op-1"],
        withdrawn: [],
        outcome: { status: "done", text: "answer: question" }
      }
    ]);

    await session.submit("message", "op-2");
    expect(said(await ended(session, 2)).slice(-2)).toEqual([
      {
        type: "text",
        text: "**Should I keep going?**",
        key: expect.any(String)
      },
      {
        type: "run-end",
        operations: ["op-2"],
        withdrawn: [],
        outcome: { status: "done", text: "answer: message" }
      }
    ]);
  });

  /**
   * A `turn/start` while the final answer streams is folded into the turn,
   * which discards that answer and answers both: one answer, no text before it.
   */
  it("answers an input sent as the answer is written in the same turn, once", async () => {
    const session = await freshSession("late", "codex");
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
      {
        type: "run-end",
        operations: ["op-1", "op-2"],
        withdrawn: [],
        outcome: { status: "done", text: "answer: final f1 + one more thing" }
      }
    ]);
    expect((await cli(session)).turns.map((turn) => turn.lines)).toEqual([
      ["final f1", "one more thing"]
    ]);
  });

  /**
   * Codex compacts at once, interrupting the turn running, so a `/compact`
   * folded in waits for the turn to end: its answer is said, and the run ends
   * with the compaction.
   */
  it("compacts for a /compact sent while a tool runs once the turn has answered", async () => {
    const session = await freshSession("compact-steered", "codex");
    await session.submit("tool t1", "op-1");
    await held(session, "t1");
    await session.submit("/compact", "op-2");
    await eventually(
      () => session.events(),
      (events) => events.some((e) => e.type === "fold")
    );
    await session.stub.free("t1");

    expect(said(await ended(session))).toEqual([
      { type: "run-start", operations: ["op-1"] },
      { type: "text", text: "working on tool t1", key: "op-1:text:0" },
      { type: "fold", operationId: "op-2" },
      { type: "text", text: "answer: tool t1", key: "op-1:answer:1" },
      {
        type: "run-end",
        operations: ["op-1", "op-2"],
        withdrawn: [],
        outcome: { status: "done", text: "" }
      }
    ]);
    const record = await cli(session);
    expect(record.turns.map((turn) => turn.lines)).toEqual([["tool t1"]]);
    expect(record.compactions).toHaveLength(1);
  });

  it("starts a new conversation in the same run once it cannot resume the one kept, and says so", async () => {
    const session = await freshSession("unresumable", "codex");
    await session.submit("lose", "op-1");
    await ended(session);
    await session.stub.crash();
    await session.submit("second", "op-2");
    const events = await ended(session, 2);
    expect(said(events).at(-1)).toMatchObject({
      outcome: { status: "done", text: "answer: second" }
    });
    expect(notes(events)).toContain(
      "Could not resume the conversation, so this one starts anew"
    );

    // The new conversation is the one kept, so a new container resumes it.
    await session.stub.crash();
    await session.submit("third", "op-3");
    expect(said(await ended(session, 3)).at(-1)).toMatchObject({
      outcome: { status: "done", text: "answer: third" }
    });
    const record = await cli(session);
    expect(record.spawns).toHaveLength(3);
    expect(record.spawns[2]!.resumed).toBeTruthy();
    expect(record.spawns[2]!.resumed).not.toBe(record.spawns[1]!.resumed);
    expect(record.turns[2]).toMatchObject({ lines: ["third"], history: 2 });
  });

  it("stops an agent still working when the run ends, and says so", async () => {
    const session = await freshSession("helper-end", "codex");
    await session.submit("helper h1", "op-1");
    const events = await ended(session);
    expect(said(events).at(-1)).toMatchObject({
      outcome: { status: "done", text: "answer: helper h1" }
    });
    expect(notes(events)).toContain(
      "Stopped helper-h1, still working when the run ended"
    );
    // Its own work is not the transcript's: only the root's call to it is.
    expect(notes(events)).not.toContain("sleep h1");
    await eventually(
      () => cli(session),
      (record) => record.interrupts.length > 0
    );
    expect((await cli(session)).interrupts).toEqual([{ agent: true }]);
  });

  it("stops its agents with the turn when the run is aborted", async () => {
    const session = await freshSession("helper-abort", "codex");
    await session.submit("helper h2 t11", "op-1");
    await held(session, "t11");
    await session.stub.abort();
    const events = await ended(session);
    expect(said(events).at(-1)).toMatchObject({
      outcome: { status: "unanswered", reason: "aborted" }
    });
    expect((await cli(session)).interrupts).toEqual([{}, { agent: true }]);
    // Stopped by the abort, so the run's end has nobody left to stop.
    expect(notes(events).filter((note) => note.startsWith("Stopped"))).toEqual(
      []
    );
  });

  it("compacts once to apply a new Definition, and not again in a new container", async () => {
    const session = await freshSession("refresh", "codex");
    await session.submit("first", "op-1");
    await ended(session);
    await session.identity.configure({
      version: "v2",
      definition: { ...TEST_DEFINITION, soul: "be thorough" }
    });
    await session.submit("second", "op-2");
    const events = await ended(session, 2);
    expect(notes(events)).toContain(
      "Compacted the conversation to apply the agent's new Definition"
    );
    await session.stub.crash();
    await session.submit("third", "op-3");
    await ended(session, 3);

    const record = await cli(session);
    expect(record.turns.map((turn) => turn.soul)).toEqual([
      "be brief",
      "be thorough",
      "be thorough"
    ]);
    expect(record.compactions).toEqual([CODEX.compaction]);
    expect(record.spawns).toHaveLength(3);
    expect(
      (await kept(session)).filter((e) => e.kind === "state").at(-1)?.values
    ).toMatchObject({ definition: "v2" });
  });

  it("goes on with the Definition it had when the compaction to apply a new one fails, and tries again at the next run", async () => {
    const session = await freshSession("refresh-fails", "codex");
    await session.submit("first", "op-1");
    await ended(session);
    const home = (await cli(session)).spawns[0]!.home;
    await session.stub.diskWrite(`${home}/.codex/.fail-compaction`, "");
    await session.identity.configure({
      version: "v2",
      definition: { ...TEST_DEFINITION, soul: "be thorough" }
    });
    await session.submit("second", "op-2");
    const failed = await ended(session, 2);
    expect(said(failed).at(-1)).toMatchObject({
      outcome: { status: "done", text: "answer: second" }
    });
    expect(notes(failed)).toContain(
      "Could not compact the conversation to apply the agent's new Definition, so this run keeps the one it had"
    );
    await session.submit("third", "op-3");
    expect(notes(await ended(session, 3))).toContain(
      "Compacted the conversation to apply the agent's new Definition"
    );

    const record = await cli(session);
    expect(record.turns.map((turn) => turn.soul)).toEqual([
      "be brief",
      "be brief",
      "be thorough"
    ]);
    expect(record.spawns).toHaveLength(3);
    expect(
      (await kept(session)).filter((e) => e.kind === "state").at(-1)?.values
    ).toMatchObject({ definition: "v2" });
  });

  it("commits what Codex wrote to memory between runs before the identity's is rendered over it", async () => {
    const session = await freshSession("between-runs", "codex");
    await session.identity.configure({
      memory: [
        { path: "MEMORY.md", content: "old", writtenAt: 100, writtenBy: "x" }
      ]
    });
    await session.submit("first", "op-1");
    await ended(session);
    const home = (await cli(session)).spawns[0]!.home;
    const memory = `${home}/.codex/memories_v2`;
    // Consolidation finishing after the run ended.
    await session.stub.diskWrite(`${memory}/MEMORY.md`, "consolidated");
    await session.stub.diskWrite(`${memory}/rollout_summaries/r1.md`, "r1");
    const note = CODEX.memory("n1.md");
    await session.submit(`remember ${note} hello`, "op-2");
    await ended(session, 2);
    // Written in the run and changed again after it: the next commit is made
    // from the run's own write.
    await session.stub.diskWrite(`${memory}/${note}`, "hello, consolidated");
    await session.submit("third", "op-3");
    await ended(session, 3);

    expect(await session.stub.diskFile(`${memory}/MEMORY.md`)).toBe(
      "consolidated"
    );
    expect(
      await session.stub.diskFile(`${memory}/rollout_summaries/r1.md`)
    ).toBe("r1");
    expect(await session.stub.diskFile(`${memory}/${note}`)).toBe(
      "hello, consolidated"
    );
    const commits = (await session.identity.logged("commits")) as {
      writes: { path: string; content: string | null }[];
    }[];
    expect(
      commits.map((commit) =>
        commit.writes.map((w) => `${w.path}: ${w.content}`).sort()
      )
    ).toEqual([
      ["MEMORY.md: consolidated", "rollout_summaries/r1.md: r1"],
      [`${note}: hello`],
      [`${note}: hello, consolidated`]
    ]);
  });

  it("leaves what Codex wrote to memory between runs in place when it cannot be committed first, and commits it at the run's end", async () => {
    const session = await freshSession("commit-refused", "codex");
    await session.identity.configure({
      memory: [
        { path: "MEMORY.md", content: "old", writtenAt: 100, writtenBy: "x" }
      ]
    });
    await session.submit("first", "op-1");
    await ended(session);
    const home = (await cli(session)).spawns[0]!.home;
    const memory = `${home}/.codex/memories_v2`;
    await session.stub.diskWrite(`${memory}/MEMORY.md`, "consolidated");
    await session.stub.diskWrite(`${memory}/rollout_summaries/r1.md`, "r1");
    await session.identity.failCommits(1);
    await session.submit("second", "op-2");
    await ended(session, 2);

    expect(await session.stub.diskFile(`${memory}/MEMORY.md`)).toBe(
      "consolidated"
    );
    expect(
      await session.stub.diskFile(`${memory}/rollout_summaries/r1.md`)
    ).toBe("r1");
    expect(
      (await session.identity.memory())
        ?.map((file) => `${file.path}: ${file.content}`)
        .sort()
    ).toEqual(["MEMORY.md: consolidated", "rollout_summaries/r1.md: r1"]);
  });

  it("keeps what Codex writes to memory while the run's prelude is fetched, and commits it at the run's end", async () => {
    const session = await freshSession("during-prelude", "codex");
    await session.identity.configure({
      memory: [
        { path: "MEMORY.md", content: "old", writtenAt: 100, writtenBy: "x" },
        {
          path: "raw_memories.md",
          content: "raw",
          writtenAt: 100,
          writtenBy: "x"
        }
      ]
    });
    await session.submit("first", "op-1");
    await ended(session);
    const home = (await cli(session)).spawns[0]!.home;
    const memory = `${home}/.codex/memories_v2`;
    // Consolidation landing after the run's first commit read the folder.
    await session.stub.writeDuringPrelude({
      [`${memory}/MEMORY.md`]: "consolidated",
      [`${memory}/rollout_summaries/r1.md`]: "r1",
      [`${memory}/raw_memories.md`]: null
    });
    await session.submit("second", "op-2");
    await ended(session, 2);

    expect(await session.stub.diskFile(`${memory}/MEMORY.md`)).toBe(
      "consolidated"
    );
    expect(
      await session.stub.diskFile(`${memory}/rollout_summaries/r1.md`)
    ).toBe("r1");
    expect(await session.stub.diskFile(`${memory}/raw_memories.md`)).toBeNull();
    expect(
      (await session.identity.memory())
        ?.map((file) => `${file.path}: ${file.content}`)
        .sort()
    ).toEqual(["MEMORY.md: consolidated", "rollout_summaries/r1.md: r1"]);
  });

  it("commits what Codex writes while the prelude is fetched from the version it wrote over, so a newer one from another session wins", async () => {
    const session = await freshSession("during-prelude-stale", "codex");
    await session.identity.configure({
      memory: [
        { path: "MEMORY.md", content: "old", writtenAt: 100, writtenBy: "x" }
      ]
    });
    await session.submit("first", "op-1");
    await ended(session);
    const home = (await cli(session)).spawns[0]!.home;
    const memory = `${home}/.codex/memories_v2`;
    await session.identity.configure({
      memory: [
        { path: "MEMORY.md", content: "theirs", writtenAt: 200, writtenBy: "y" }
      ]
    });
    await session.stub.writeDuringPrelude({
      [`${memory}/MEMORY.md`]: "consolidated"
    });
    await session.submit("second", "op-2");
    await ended(session, 2);
    expect(
      (await session.identity.memory())?.map((file) => file.content)
    ).toEqual(["theirs"]);
    // The next run renders the identity's over the write it refused.
    await session.submit("third", "op-3");
    await ended(session, 3);
    expect(await session.stub.diskFile(`${memory}/MEMORY.md`)).toBe("theirs");
  });

  it("keeps Codex's memory baseline through renders and containers, so only a changed folder consolidates", async () => {
    const session = await freshSession("baseline", "codex");
    await session.identity.configure({
      memory: [
        {
          path: "memory_summary.md",
          content: "# one",
          writtenAt: 100,
          writtenBy: "x"
        }
      ]
    });
    await session.submit("first", "op-1");
    await ended(session);
    const home = (await cli(session)).spawns[0]!.home;
    const memory = `${home}/.codex/memories_v2`;
    const written = await session.stub.diskTime(`${memory}/memory_summary.md`);
    await session.submit("second", "op-2");
    await ended(session, 2);
    // Rendered again as it was: not rewritten, and the baseline is still there.
    expect(await session.stub.diskTime(`${memory}/memory_summary.md`)).toBe(
      written
    );
    expect(
      await session.stub.diskFile(`${memory}/.git/baseline`)
    ).not.toBeNull();
    expect((await cli(session)).consolidations).toBe(1);

    // A new container restores the baseline, and the folder is unchanged.
    await session.stub.crash();
    await session.submit("third", "op-3");
    await ended(session, 3);
    expect((await cli(session)).consolidations).toBe(1);

    // Another session changed the memory: the next process consolidates it.
    await session.identity.configure({
      memory: [
        {
          path: "memory_summary.md",
          content: "# two",
          writtenAt: 200,
          writtenBy: "y"
        }
      ]
    });
    await session.stub.crash();
    await session.submit("fourth", "op-4");
    await ended(session, 4);
    expect((await cli(session)).consolidations).toBe(2);
  });

  it("removes the memory the identity no longer holds, and never touches or commits Codex's own files there", async () => {
    const session = await freshSession("machinery", "codex");
    await session.identity.configure({
      memory: [
        { path: "MEMORY.md", content: "x", writtenAt: 100, writtenBy: "x" }
      ]
    });
    await session.submit("first", "op-1");
    await ended(session);
    await session.identity.configure({ memory: [] });
    const note = CODEX.memory("n1.md");
    await session.submit(`remember ${note} hello`, "op-2");
    await ended(session, 2);

    const home = (await cli(session)).spawns[0]!.home;
    const files = (await session.stub.diskFiles(`${home}/.codex/memories_v2`))
      .map((path) => path.slice(`${home}/.codex/memories_v2/`.length))
      .sort();
    expect(files).toEqual([
      ".git/baseline",
      "extensions/ad_hoc/instructions.md",
      note
    ]);
    const commits = (await session.identity.logged("commits")) as {
      writes: { path: string }[];
    }[];
    expect(
      commits.flatMap((commit) => commit.writes.map((w) => w.path))
    ).toEqual([note]);
  });
});
