import type {
  SessionCommand,
  SessionProcess,
  SessionSpawn
} from "../../src/sandbox/daemon/session-adapter.js";
import type { CliRecord, Holds, MemoryFs, TurnSeen } from "./fake-cli.js";

/**
 * Codex's app-server, spoken the way 0.177.4 spoke in the 2b spikes, for a
 * session sandbox's specs: workerd cannot spawn, so the real driver and the
 * real session adapter talk to this instead.
 *
 * What it keeps to, because the driver's correctness rests on each:
 *
 * - a `turn/start` while a root turn runs is folded into it: the response names
 *   the running turn, and the input's `userMessage` item, with its
 *   `clientUserMessageId` as `clientId`, comes when the turn takes it;
 * - one folded while the final answer streams discards that answer, which never
 *   completes, and the turn answers again;
 * - `turn/interrupt` ends the turn `interrupted`, keeping an input already
 *   folded into it, and starts nothing;
 * - `thread/resume` of a thread the home does not hold is refused with
 *   "no rollout found"; a resumed thread keeps its soul until a compaction in
 *   the process that resumed it, which takes the soul the resume carried;
 * - `thread/compact/start` is a turn of its own, holding a `contextCompaction`
 *   item, with `compact_prompt` as its prompt. Sent while a turn runs, it
 *   interrupts that turn first. It fails, applying nothing, when
 *   `$CODEX_HOME/.fail-compaction` exists, which it removes;
 * - a helper agent runs in a thread of its own, its turn outliving the root's
 *   and untouched by the root's interrupt;
 * - with memory on, a folder unlike its git baseline is consolidated when the
 *   process starts.
 *
 * An input's text is its script, as `./fake-claude.ts`'s is: `tool`, `final`,
 * `remember`, `forget`, `keep`, `drop`, `lose`, `woken` and `crash` do what
 * they do there, `keep` and `drop` under `.codex/sessions`; `helper <name>`
 * starts an agent whose command is held until the spec releases `<name>`, and
 * `helper <name> <tool>` holds the root turn on `<tool>` meanwhile;
 * `question` and `message` call Codex's own tools for the person, its
 * question tool and its mid-turn message, each of which returns at once.
 */

interface Line {
  id: string;
  text: string;
}

interface Turn {
  id: string;
  /** What it took, the lead first. */
  lines: Line[];
  /** Folded in, and not taken yet. */
  pending: Line[];
  phase: "busy" | "tool" | "final";
  /** Its streaming answer was discarded by a fold. */
  restart: boolean;
  stopped: boolean;
  stop?: () => void;
  /** Settles once it has ended. */
  ended?: Promise<void>;
}

interface Agent {
  turn: string;
  stopped: boolean;
  done: boolean;
  stop?: () => void;
}

/** A {@link SessionSpawn} that starts {@link FakeCodex}es on `fs`. */
export function fakeCodexSpawn(
  fs: MemoryFs,
  record: CliRecord,
  holds: Holds
): SessionSpawn {
  return (command, on) => new FakeCodex(fs, record, holds, command, on);
}

/** What the `question` script asks through Codex's own question tool. */
export const CODEX_QUESTIONS = [
  { title: "Which branch?", options: ["main", "dev"] },
  { title: "Anything else?", options: null }
];

/** Codex's own note-taking instructions, which it writes into the memory folder. */
const NOTE_INSTRUCTIONS = "append a note under notes/";

class FakeCodex implements SessionProcess {
  readonly #fs: MemoryFs;
  readonly #record: CliRecord;
  readonly #holds: Holds;
  readonly #on: Parameters<SessionSpawn>[1];
  /** `CODEX_HOME`. */
  readonly #codex: string;
  /** `config.toml`, as it was when the process started. */
  readonly #config: Record<string, unknown>;
  #exited = false;
  #root: string | undefined;
  /** The soul a resume carried, which the next compaction applies. */
  #resumedSoul: string | null | undefined;
  #turn: Turn | undefined;
  #compacting = false;
  readonly #agents = new Map<string, Agent>();
  #reading: Promise<void> = Promise.resolve();

  constructor(
    fs: MemoryFs,
    record: CliRecord,
    holds: Holds,
    command: SessionCommand,
    on: Parameters<SessionSpawn>[1]
  ) {
    this.#fs = fs;
    this.#record = record;
    this.#holds = holds;
    this.#on = on;
    record.spawns.push({
      argv: [...command.argv],
      env: { ...command.env },
      home: command.home
    });
    this.#codex = command.env.CODEX_HOME ?? `${command.home}/.codex`;
    this.#config = parseToml(fs.text(`${this.#codex}/config.toml`) ?? "");
  }

  write(text: string): void {
    if (this.#exited) return;
    const message = JSON.parse(text) as Record<string, unknown>;
    this.#reading = this.#reading
      .then(() => this.#read(message))
      .catch((err: unknown) => this.#exit(1, `fake codex: ${String(err)}`));
  }

  kill(force?: boolean): void {
    if (this.#exited) return;
    this.#turn?.stop?.();
    for (const agent of this.#agents.values()) agent.stop?.();
    this.#exit(force ? null : 0, "");
  }

  async #read(message: Record<string, unknown>): Promise<void> {
    if (this.#exited || typeof message.method !== "string") return;
    const id = message.id;
    const params = (message.params ?? {}) as Record<string, unknown>;
    switch (message.method) {
      case "initialize":
        await this.#consolidate();
        return this.#respond(id, { userAgent: "fake-codex" });
      case "initialized":
        return;
      case "thread/start":
        return this.#threadStart(id, params);
      case "thread/resume":
        return this.#threadResume(id, params);
      case "turn/start":
        return this.#turnStart(id, params);
      case "turn/interrupt":
        return this.#interrupt(id, params);
      case "thread/compact/start":
        return this.#compact(id);
      default:
        return this.#refuse(id, `unknown method ${message.method}`);
    }
  }

  async #threadStart(id: unknown, params: Record<string, unknown>) {
    const thread = crypto.randomUUID();
    this.#root = thread;
    await this.#append({
      type: "meta",
      soul: str(params.developerInstructions) ?? null
    });
    this.#respond(id, { thread: { id: thread } });
    this.#say("thread/started", { thread: { id: thread } });
  }

  #threadResume(id: unknown, params: Record<string, unknown>) {
    const thread = String(params.threadId);
    this.#record.spawns.at(-1)!.resumed = thread;
    if (this.#fs.text(this.#rollout(thread)) === null)
      return this.#refuse(id, `no rollout found for thread id ${thread}`);
    this.#root = thread;
    this.#resumedSoul = str(params.developerInstructions) ?? null;
    this.#respond(id, { thread: { id: thread } });
  }

  async #turnStart(id: unknown, params: Record<string, unknown>) {
    if (params.threadId !== this.#root)
      return this.#refuse(id, `thread not found: ${String(params.threadId)}`);
    const input = (params.input as { text: string }[])[0]!;
    const line = { id: String(params.clientUserMessageId), text: input.text };
    const running = this.#turn;
    if (this.#compacting) return this.#refuse(id, "a compaction is running");
    if (running) {
      running.pending.push(line);
      if (running.phase === "final") running.restart = true;
      return this.#respond(id, {
        turn: { id: running.id, status: "inProgress" }
      });
    }
    if (line.text === "woken") this.#wake();
    const turn: Turn = {
      id: crypto.randomUUID(),
      lines: [line],
      pending: [],
      phase: "busy",
      restart: false,
      stopped: false
    };
    this.#turn = turn;
    this.#respond(id, { turn: { id: turn.id, status: "inProgress" } });
    turn.ended = this.#work(turn).finally(() => {
      if (this.#turn === turn) this.#turn = undefined;
    });
  }

  /** A turn Codex ran on its own: it answers no input written to it. */
  #wake(): void {
    const turn = crypto.randomUUID();
    const threadId = this.#root;
    this.#say("turn/started", { threadId, turn: { id: turn } });
    this.#item("completed", turn, {
      type: "agentMessage",
      id: `wake-${turn}`,
      text: "woke myself",
      phase: "final_answer"
    });
    this.#say("turn/completed", {
      threadId,
      turn: { id: turn, status: "completed", error: null }
    });
  }

  async #work(turn: Turn): Promise<void> {
    const lead = turn.lines[0]!;
    const seen = this.#seen(turn);
    this.#record.turns.push(seen);
    this.#say("turn/started", {
      threadId: this.#root,
      turn: { id: turn.id, status: "inProgress" }
    });
    await this.#take(turn, lead, seen, false);
    if (turn.stopped) return this.#stopped(turn);
    const [verb, name, ...rest] = lead.text.split(" ");
    if (verb === "crash") {
      this.#exit(1, "boom");
      return;
    }
    const memory = this.#memoryDir();
    if (verb === "remember" && name && memory)
      await this.#fs.write(`${memory}/${name}`, rest.join(" "));
    if (verb === "forget" && name && memory)
      await this.#fs.rm(`${memory}/${name}`);
    if (verb === "keep" && name)
      await this.#fs.write(this.#stateFile(name), rest.join(" "));
    if (verb === "drop" && name) await this.#fs.rm(this.#stateFile(name));
    if (verb === "question" || verb === "message") {
      // As 0.177.4 put them on the wire, under the tool call's id.
      const item = {
        type: "agentMessage",
        id: `call-${turn.id}`,
        phase: "final_answer",
        delivery: "async",
        ...(verb === "question"
          ? {
              text: "Which branch?\n- main\n- dev\n\nAnything else?",
              questions: CODEX_QUESTIONS
            }
          : { text: "**Should I keep going?**", questions: null })
      };
      this.#item("started", turn.id, item);
      this.#item("completed", turn.id, item);
    }
    if (verb === "helper" && name) this.#helper(turn, name);
    // `helper <name> <tool>` holds the root turn on `<tool>` too.
    const held =
      verb === "tool" ? name : verb === "helper" ? rest[0] : undefined;
    if (held) {
      this.#item("completed", turn.id, {
        type: "agentMessage",
        id: `say-${turn.id}`,
        text: `working on ${lead.text}`,
        phase: "commentary"
      });
      const command = {
        type: "commandExecution",
        id: `cmd-${turn.id}`,
        command: `sleep ${held}`,
        cwd: "/workspace",
        commandActions: [],
        status: "inProgress"
      };
      this.#item("started", turn.id, command);
      turn.phase = "tool";
      await this.#hold(turn, held);
      if (turn.stopped) return this.#stopped(turn);
      this.#item("completed", turn.id, {
        ...command,
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "ok"
      });
      turn.phase = "busy";
    }
    if (verb === "final" && name) {
      this.#item("started", turn.id, {
        type: "agentMessage",
        id: `answer-${turn.id}-0`,
        text: "",
        phase: "final_answer"
      });
      turn.phase = "final";
      await this.#hold(turn, name);
      if (turn.stopped) return this.#stopped(turn);
      turn.phase = "busy";
    }
    // What was folded in meanwhile goes in beside the turn's work, and the
    // turn answers it too.
    for (const line of turn.pending.splice(0))
      await this.#take(turn, line, seen, true);
    const answer = `answer: ${turn.lines.map((line) => line.text).join(" + ")}`;
    this.#item("completed", turn.id, {
      type: "agentMessage",
      id: `answer-${turn.id}-1`,
      text: answer,
      phase: "final_answer"
    });
    await this.#append({ type: "assistant", text: answer });
    if (verb === "lose") await this.#fs.rm(this.#rollout(this.#root!));
    this.#say("turn/completed", {
      threadId: this.#root,
      turn: { id: turn.id, status: "completed", error: null }
    });
  }

  /** An input the turn takes: its `userMessage` item, and the history. */
  async #take(
    turn: Turn,
    line: Line,
    seen: TurnSeen,
    folded: boolean
  ): Promise<void> {
    if (folded) {
      turn.lines.push(line);
      seen.lines.push(line.text);
    }
    const item = {
      type: "userMessage",
      id: `user-${line.id}`,
      clientId: line.id,
      content: [{ type: "text", text: line.text }]
    };
    this.#item("started", turn.id, item);
    this.#item("completed", turn.id, item);
    await this.#append({ type: "user", text: line.text });
  }

  /** An interrupted turn: an input folded into it stays, unseen by this turn. */
  async #stopped(turn: Turn): Promise<void> {
    for (const line of turn.pending.splice(0)) {
      const item = {
        type: "userMessage",
        id: `user-${line.id}`,
        clientId: line.id,
        content: [{ type: "text", text: line.text }]
      };
      this.#item("started", turn.id, item);
      this.#item("completed", turn.id, item);
      await this.#append({ type: "user", text: line.text });
    }
    this.#say("turn/completed", {
      threadId: this.#root,
      turn: { id: turn.id, status: "interrupted", error: null }
    });
  }

  /** An agent the root starts, which works in a thread of its own until `name` is released. */
  #helper(turn: Turn, name: string): void {
    const thread = crypto.randomUUID();
    const call = {
      type: "collabAgentToolCall",
      id: `spawn-${name}`,
      tool: "spawnAgent",
      prompt: `help with ${name}`,
      senderThreadId: this.#root,
      receiverThreadIds: [] as string[],
      agentsStates: {},
      status: "inProgress"
    };
    this.#item("started", turn.id, call);
    this.#item("completed", turn.id, {
      ...call,
      receiverThreadIds: [thread],
      status: "completed"
    });
    this.#item("completed", turn.id, {
      type: "subAgentActivity",
      id: `activity-${thread}-started`,
      agentPath: `helper-${name}`,
      agentThreadId: thread,
      kind: "started"
    });
    this.#say("thread/started", { thread: { id: thread } });
    const agent: Agent = {
      turn: crypto.randomUUID(),
      stopped: false,
      done: false
    };
    this.#agents.set(thread, agent);
    void this.#agentWork(thread, agent, name);
  }

  async #agentWork(thread: string, agent: Agent, name: string): Promise<void> {
    this.#say("turn/started", {
      threadId: thread,
      turn: { id: agent.turn, status: "inProgress" }
    });
    const command = {
      type: "commandExecution",
      id: `agent-cmd-${agent.turn}`,
      command: `sleep ${name}`,
      cwd: "/workspace",
      commandActions: [],
      status: "inProgress"
    };
    this.#say("item/started", {
      threadId: thread,
      turnId: agent.turn,
      item: command
    });
    await new Promise<void>((resolve) => {
      agent.stop = resolve;
      void this.#holds.until(name).then(resolve);
    });
    agent.done = true;
    if (this.#exited) return;
    this.#say("item/completed", {
      threadId: thread,
      turnId: agent.turn,
      item: { ...command, status: agent.stopped ? "failed" : "completed" }
    });
    this.#say("turn/completed", {
      threadId: thread,
      turn: {
        id: agent.turn,
        status: agent.stopped ? "interrupted" : "completed",
        error: null
      }
    });
    // The root hears of it outside any turn of its own.
    this.#say("item/completed", {
      threadId: this.#root,
      turnId: "",
      item: {
        type: "subAgentActivity",
        id: `activity-${thread}-done`,
        agentPath: `helper-${name}`,
        agentThreadId: thread,
        kind: agent.stopped ? "interrupted" : "completed"
      }
    });
  }

  #interrupt(id: unknown, params: Record<string, unknown>): void {
    const thread = String(params.threadId);
    const turnId = String(params.turnId);
    if (thread === this.#root) {
      const turn = this.#turn;
      if (!turn || turn.id !== turnId)
        return this.#refuse(id, "no active turn to interrupt");
      this.#record.interrupts.push({});
      this.#respond(id, {});
      turn.stopped = true;
      turn.stop?.();
      return;
    }
    const agent = this.#agents.get(thread);
    if (!agent || agent.done || agent.turn !== turnId)
      return this.#refuse(id, "no active turn to interrupt");
    this.#record.interrupts.push({ agent: true });
    this.#respond(id, {});
    agent.stopped = true;
    agent.stop?.();
  }

  async #compact(id: unknown): Promise<void> {
    if (this.#compacting) return this.#refuse(id, "a compaction is running");
    this.#compacting = true;
    this.#respond(id, {});
    const running = this.#turn;
    if (running) {
      running.stopped = true;
      running.stop?.();
      await running.ended;
    }
    const turn = crypto.randomUUID();
    this.#say("turn/started", {
      threadId: this.#root,
      turn: { id: turn, status: "inProgress" }
    });
    const item = { type: "contextCompaction", id: `compaction-${turn}` };
    this.#item("started", turn, item);
    const fail = `${this.#codex}/.fail-compaction`;
    if (this.#fs.text(fail) !== null) {
      await this.#fs.rm(fail);
      this.#compacting = false;
      this.#say("turn/completed", {
        threadId: this.#root,
        turn: {
          id: turn,
          status: "failed",
          error: { message: "the model refused to compact" }
        }
      });
      return;
    }
    const prompt = this.#config.compact_prompt;
    this.#record.compactions.push({
      instructions: typeof prompt === "string" ? prompt : null
    });
    const soul =
      this.#resumedSoul !== undefined ? this.#resumedSoul : this.#soul();
    this.#resumedSoul = undefined;
    await this.#append({ type: "compacted", soul });
    this.#item("completed", turn, item);
    this.#compacting = false;
    this.#say("turn/completed", {
      threadId: this.#root,
      turn: { id: turn, status: "completed", error: null }
    });
  }

  /** At start, with memory on: a folder unlike its baseline is consolidated. */
  async #consolidate(): Promise<void> {
    const dir = this.#memoryDir();
    if (!dir) return;
    await this.#fs.write(
      `${dir}/extensions/ad_hoc/instructions.md`,
      NOTE_INSTRUCTIONS
    );
    const files = [...this.#memory(dir)].sort();
    const now = JSON.stringify(files);
    const baseline = this.#fs.text(`${dir}/.git/baseline`);
    if (baseline === now) return;
    if (baseline !== null || files.length > 0) this.#record.consolidations += 1;
    await this.#fs.write(`${dir}/.git/baseline`, now);
  }

  #seen(turn: Turn): TurnSeen {
    const dir = this.#memoryDir();
    const skills = `${this.#codex}/skills`;
    return {
      lines: turn.lines.map((line) => line.text),
      soul: this.#soul(),
      servers: Object.keys(
        (this.#config.mcp_servers ?? {}) as Record<string, unknown>
      ).sort(),
      skills: this.#fs
        .under(skills)
        .map((path) => path.slice(skills.length + 1))
        .filter((path) => !path.startsWith("."))
        .sort(),
      memory: dir ? Object.fromEntries(this.#memory(dir)) : null,
      history: this.#entries().filter(
        (entry) => entry.type === "user" || entry.type === "assistant"
      ).length
    };
  }

  /** The memory the model reads: the folder, but for Codex's own files in it. */
  #memory(dir: string): [string, string][] {
    return this.#fs
      .under(dir)
      .map((path) => path.slice(dir.length + 1))
      .filter(
        (path) =>
          !path.split("/").some((part) => part.startsWith(".")) &&
          !/^extensions\/[^/]+\/instructions\.md$/.test(path)
      )
      .map((path) => [path, this.#fs.text(`${dir}/${path}`) ?? ""]);
  }

  #memoryDir(): string | null {
    const features = (this.#config.features ?? {}) as Record<string, unknown>;
    return features.memories === true ? `${this.#codex}/memories_v2` : null;
  }

  /** The thread's soul: what started it, or what its last compaction applied. */
  #soul(): string | null {
    let soul: string | null = null;
    for (const entry of this.#entries())
      if (entry.type === "meta" || entry.type === "compacted")
        soul = (entry.soul as string | null) ?? null;
    return soul;
  }

  #rollout(thread: string): string {
    return `${this.#codex}/sessions/${thread}.jsonl`;
  }

  #stateFile(path: string): string {
    return `${this.#codex}/sessions/${path}`;
  }

  #entries(): Record<string, unknown>[] {
    if (!this.#root) return [];
    return (this.#fs.text(this.#rollout(this.#root)) ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  async #append(entry: Record<string, unknown>): Promise<void> {
    const path = this.#rollout(this.#root!);
    const was = this.#fs.text(path) ?? "";
    await this.#fs.write(path, `${was}${JSON.stringify(entry)}\n`);
  }

  async #hold(turn: Turn, name: string): Promise<void> {
    await new Promise<void>((resolve) => {
      turn.stop = resolve;
      void this.#holds.until(name).then(resolve);
    });
    turn.stop = undefined;
  }

  #item(phase: "started" | "completed", turnId: string, item: unknown): void {
    this.#say(`item/${phase}`, { threadId: this.#root, turnId, item });
  }

  #respond(id: unknown, result: unknown): void {
    if (this.#exited) return;
    this.#on.line(JSON.stringify({ id, result }));
  }

  #refuse(id: unknown, message: string): void {
    if (this.#exited) return;
    this.#on.line(JSON.stringify({ id, error: { code: -32600, message } }));
  }

  #say(method: string, params: unknown): void {
    if (this.#exited) return;
    this.#on.line(JSON.stringify({ method, params }));
  }

  #exit(code: number | null, stderr: string): void {
    if (this.#exited) return;
    this.#exited = true;
    this.#record.exits.push({ code, stderr });
    const on = this.#on;
    setTimeout(() => on.exit(code, stderr), 0);
  }
}

/** The TOML the driver writes: tables, and values JSON can read. */
function parseToml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let table = root;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      table = root;
      for (const key of header[1]!.split(".")) {
        table[key] ??= {};
        table = table[key] as Record<string, unknown>;
      }
      continue;
    }
    const at = line.indexOf("=");
    table[line.slice(0, at).trim()] = JSON.parse(line.slice(at + 1).trim());
  }
  return root;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}
