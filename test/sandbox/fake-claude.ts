import type {
  SessionCommand,
  SessionFs,
  SessionProcess,
  SessionSpawn
} from "../../src/sandbox/daemon/session-adapter.js";

/**
 * Claude Code's stream-json, spoken the way the CLI spoke it in the 2a spikes,
 * for a session sandbox's specs: workerd cannot spawn, so the real driver and
 * the real session adapter talk to this instead.
 *
 * What it keeps to, because the adapter's correctness rests on each:
 *
 * - every stdin line with a `uuid` gets `command_lifecycle` lines: `queued`,
 *   `started`, then `completed` or `cancelled`; a line folded into a turn
 *   completes before the turn's `result`, and the lead just after it;
 * - every `result` names the lines it answered in `user_message_uuids`;
 * - a line written while a tool runs is folded into that turn when the tool
 *   returns; one written while the final text streams waits, and runs as a turn
 *   of its own with its own `result` after the first;
 * - `interrupt` ends the turn `error_during_execution`, and cancels the lines
 *   still queued only with `cancel_queued`; without it they run at once;
 * - `--resume` of a conversation the home does not hold answers a lone
 *   `result` naming no line, and exits 1 before reading any; one resumed
 *   without `--system-prompt-snapshot off` keeps the soul and servers its
 *   first request had;
 * - `/compact` reads what the `PreCompact` hook prints.
 *
 * A line's text is its script: `tool <name>` calls a tool held until the spec
 * releases `<name>`; `final <name>` writes its answer and holds the `result`;
 * `remember <path> <text>` and `forget <path>` change a memory file; `keep
 * <path> <text>` and `drop <path>` rewrite and remove a file of its own state,
 * under `.claude/projects`; `lose` removes the conversation's file once the
 * turn is written; `woken` finds the CLI in a turn it started itself, which
 * answers first; `crash` exits 1. Any other text is answered at once. A turn
 * answers `answer: <every line it took, joined by " + ">`.
 */

/** The disk of one container: gone when the container is. */
export class MemoryFs implements SessionFs {
  readonly #files = new Map<string, { data: Uint8Array; mtimeMs: number }>();
  /** A write's time: workerd's clock stands still between I/O. */
  #clock = 1;
  /** Text the next read of a path containing `match` finds appended first. */
  #grow: { match: string; text: string } | undefined;

  /**
   * Append `text` to the next file read whose path contains `match`, as it is
   * read: a CLI writing between the reader's `stat` and its `read`.
   */
  growNextRead(match: string, text: string): void {
    this.#grow = { match, text };
  }

  async files(dir: string): Promise<string[]> {
    return this.under(dir);
  }

  /** {@link files}, at once: what the fake CLI reads its own home with. */
  under(dir: string): string[] {
    return [...this.#files.keys()].filter((path) => path.startsWith(`${dir}/`));
  }

  async stat(path: string): Promise<{ size: number; mtimeMs: number } | null> {
    const file = this.#files.get(path);
    return file ? { size: file.data.length, mtimeMs: file.mtimeMs } : null;
  }

  async read(path: string, from = 0): Promise<Uint8Array> {
    const grow = this.#grow;
    if (grow && path.includes(grow.match)) {
      this.#grow = undefined;
      await this.write(path, `${this.text(path) ?? ""}${grow.text}`);
    }
    const file = this.#files.get(path);
    if (!file) throw new Error(`ENOENT: ${path}`);
    return file.data.slice(from);
  }

  async write(
    path: string,
    data: Uint8Array | string,
    offset = 0
  ): Promise<void> {
    const bytes =
      typeof data === "string" ? new TextEncoder().encode(data) : data;
    const was = this.#files.get(path)?.data ?? new Uint8Array();
    const next = new Uint8Array(offset + bytes.length);
    next.set(was.subarray(0, Math.min(offset, was.length)));
    next.set(bytes, offset);
    this.#files.set(path, { data: next, mtimeMs: this.#clock++ });
  }

  async rm(path: string): Promise<void> {
    for (const key of [...this.#files.keys()])
      if (key === path || key.startsWith(`${path}/`)) this.#files.delete(key);
  }

  /** `path` as text, or `null`. */
  text(path: string): string | null {
    const file = this.#files.get(path);
    return file ? new TextDecoder().decode(file.data) : null;
  }
}

/** What one turn found in the home and the argv, as the model would have. */
export interface TurnSeen {
  /** The lines it took, the lead first. */
  lines: string[];
  soul: string | null;
  servers: string[];
  skills: string[];
  /** Memory files by path, or `null` with memory off. */
  memory: Record<string, string> | null;
  /** Earlier entries of the conversation, when this process resumed one. */
  history: number;
}

/** Everything the CLI was asked and did, across every container of one sandbox. */
export interface CliRecord {
  spawns: { argv: string[]; env: Record<string, string>; home: string }[];
  turns: TurnSeen[];
  interrupts: { cancelQueued: boolean }[];
  compactions: { instructions: string | null }[];
  /** Processes that exited, and how. */
  exits: { code: number | null; stderr: string }[];
}

export function emptyRecord(): CliRecord {
  return { spawns: [], turns: [], interrupts: [], compactions: [], exits: [] };
}

/** A tool or a result held until the spec releases its name. */
export class Holds {
  readonly #waiting = new Map<string, () => void>();
  readonly #released = new Set<string>();

  until(name: string): Promise<void> {
    if (this.#released.has(name)) return Promise.resolve();
    return new Promise((resolve) => this.#waiting.set(name, resolve));
  }

  /** Whether something waits on `name` now. */
  holding(name: string): boolean {
    return this.#waiting.has(name);
  }

  release(name: string): void {
    this.#released.add(name);
    this.#waiting.get(name)?.();
    this.#waiting.delete(name);
  }
}

interface Line {
  uuid: string;
  text: string;
}

interface Turn {
  lines: Line[];
  phase: "tool" | "final" | "busy";
  compaction: boolean;
  /** Ends the turn's wait early, for an interrupt. */
  stop?: () => void;
  stopped: boolean;
}

/** A {@link SessionSpawn} that starts {@link FakeClaude}s on `fs`. */
export function fakeClaudeSpawn(
  fs: MemoryFs,
  record: CliRecord,
  holds: Holds
): SessionSpawn {
  return (command, on) => new FakeClaude(fs, record, holds, command, on);
}

class FakeClaude implements SessionProcess {
  readonly #queue: Line[] = [];
  #turn: Turn | undefined;
  #exited = false;
  /** Refusing its resume: it reads no line. */
  #refused = false;
  readonly #session: string;
  readonly #resumed: boolean;
  readonly #fs: MemoryFs;
  readonly #record: CliRecord;
  readonly #holds: Holds;
  readonly #command: SessionCommand;
  readonly #on: Parameters<SessionSpawn>[1];
  /** stdin, read in order, as a process reads it. */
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
    this.#command = command;
    this.#on = on;
    record.spawns.push({
      argv: [...command.argv],
      env: { ...command.env },
      home: command.home
    });
    const resume = flag(command.argv, "--resume");
    this.#session = resume ?? crypto.randomUUID();
    this.#resumed = resume !== undefined;
    if (resume !== undefined && this.#fs.text(this.#file()) === null) {
      this.#refused = true;
      setTimeout(() => this.#refuse(resume), 0);
    } else if (resume === undefined) {
      void this.#fs.write(
        this.#file(),
        `${JSON.stringify({
          type: "snapshot",
          soul: this.#soul(),
          servers: this.#servers()
        })}\n`
      );
    }
  }

  write(text: string): void {
    if (this.#exited || this.#refused) return;
    const message = JSON.parse(text) as Record<string, unknown>;
    this.#reading = this.#reading
      .then(() => this.#read(message))
      .catch((err: unknown) => this.#exit(1, `fake claude: ${String(err)}`));
  }

  kill(force?: boolean): void {
    if (this.#exited) return;
    this.#turn?.stop?.();
    this.#exit(force ? null : 0, "");
  }

  /** A resume the home cannot serve, answered as the CLI answers it. */
  #refuse(id: string): void {
    const reason = `No conversation found with session ID: ${id}`;
    this.#say({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 0,
      result: "",
      session_id: id,
      errors: [reason]
    });
    this.#exit(1, reason);
  }

  async #read(message: Record<string, unknown>): Promise<void> {
    if (this.#exited) return;
    if (message.type === "control_request") {
      const request = message.request as Record<string, unknown>;
      if (request.subtype === "interrupt")
        this.#interrupt(
          String(message.request_id),
          request.cancel_queued === true
        );
      return;
    }
    if (message.type !== "user" || typeof message.uuid !== "string") return;
    const content = (message.message as { content: unknown }).content;
    const line = { uuid: message.uuid, text: String(content) };
    this.#say({
      type: "command_lifecycle",
      command_uuid: line.uuid,
      state: "queued"
    });
    this.#queue.push(line);
    if (!this.#turn) void this.#next();
  }

  #interrupt(requestId: string, cancelQueued: boolean): void {
    this.#record.interrupts.push({ cancelQueued });
    const cancelled = cancelQueued ? this.#queue.splice(0) : [];
    for (const line of cancelled) this.#lifecycle(line, "cancelled");
    this.#say({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: requestId,
        response: {
          still_queued: this.#queue.map((line) => line.uuid),
          cancelled: cancelled.map((line) => line.uuid)
        }
      }
    });
    const turn = this.#turn;
    if (!turn) return;
    turn.stopped = true;
    turn.stop?.();
  }

  /** The next queued line, as a turn of its own. */
  async #next(): Promise<void> {
    const lead = this.#queue.shift();
    if (!lead || this.#exited) return;
    const turn: Turn = {
      lines: [lead],
      phase: "busy",
      compaction: lead.text.trim() === "/compact",
      stopped: false
    };
    this.#turn = turn;
    if (lead.text === "woken") this.#wake();
    this.#lifecycle(lead, "started");
    this.#say({
      type: "system",
      subtype: "init",
      session_id: this.#session,
      cwd: "/workspace",
      model: "claude-test"
    });
    try {
      if (turn.compaction) await this.#compact(turn);
      else await this.#work(turn, lead);
    } finally {
      if (this.#turn === turn) this.#turn = undefined;
    }
    if (this.#queue.length > 0) await this.#next();
  }

  /** A turn the CLI ran on its own, as a wakeup runs: it answers no line written to it. */
  #wake(): void {
    this.#say({
      type: "system",
      subtype: "init",
      session_id: this.#session,
      cwd: "/workspace",
      model: "claude-test"
    });
    this.#say({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "woke myself",
      session_id: this.#session,
      num_turns: 1,
      user_message_uuids: ["wakeup"]
    });
  }

  async #work(turn: Turn, lead: Line): Promise<void> {
    const seen = this.#seen(turn);
    this.#record.turns.push(seen);
    await this.#append({ type: "user", text: lead.text });
    const [verb, name, ...rest] = lead.text.split(" ");
    if (verb === "crash") {
      this.#exit(1, "boom");
      return;
    }
    if (verb === "remember" && name) await this.#remember(name, rest.join(" "));
    if (verb === "forget" && name) await this.#forget(name);
    if (verb === "keep" && name)
      await this.#fs.write(this.#stateFile(name), rest.join(" "));
    if (verb === "drop" && name) await this.#fs.rm(this.#stateFile(name));
    if (verb === "tool" && name) {
      turn.phase = "tool";
      this.#say({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: `working on ${lead.text}` },
            {
              type: "tool_use",
              id: `tool-${name}`,
              name: "Bash",
              input: { command: `sleep ${name}` }
            }
          ]
        }
      });
      await this.#hold(turn, name);
      if (turn.stopped) return this.#stopped(turn);
      // The tool returned: what was written meanwhile goes in beside its result.
      for (const line of this.#queue.splice(0)) {
        turn.lines.push(line);
        seen.lines.push(line.text);
        this.#lifecycle(line, "started");
        await this.#append({ type: "user", text: line.text });
      }
      this.#say({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: `tool-${name}`, content: "ok" }
          ]
        }
      });
    }
    const answer = `answer: ${turn.lines.map((line) => line.text).join(" + ")}`;
    this.#say({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: answer }] }
    });
    if (verb === "final" && name) {
      turn.phase = "final";
      await this.#hold(turn, name);
      if (turn.stopped) return this.#stopped(turn);
    }
    await this.#append({ type: "assistant", text: answer });
    if (verb === "lose") await this.#fs.rm(this.#file());
    for (const line of turn.lines.slice(1)) this.#lifecycle(line, "completed");
    this.#say({
      type: "result",
      subtype: "success",
      is_error: false,
      result: answer,
      session_id: this.#session,
      num_turns: 1,
      user_message_uuids: turn.lines.map((line) => line.uuid)
    });
    this.#lifecycle(lead, "completed");
  }

  /** An interrupted turn, as the CLI ends one. */
  #stopped(turn: Turn): void {
    this.#say({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "aborted_tools",
      session_id: this.#session,
      num_turns: 1,
      user_message_uuids: turn.lines.map((line) => line.uuid)
    });
    for (const line of turn.lines) this.#lifecycle(line, "cancelled");
  }

  async #compact(turn: Turn): Promise<void> {
    const instructions = await this.#preCompact();
    this.#record.compactions.push({ instructions });
    this.#say({ type: "system", subtype: "status", status: "compacting" });
    this.#say({ type: "system", subtype: "compact_boundary" });
    this.#say({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "",
      session_id: this.#session,
      num_turns: 0,
      user_message_uuids: turn.lines.map((line) => line.uuid)
    });
    for (const line of turn.lines) this.#lifecycle(line, "completed");
  }

  /** What the `PreCompact` hooks in the home's settings print. */
  async #preCompact(): Promise<string | null> {
    const settings = this.#json<{
      hooks?: { PreCompact?: { hooks: { command: string }[] }[] };
    }>(`${this.#command.home}/.claude/settings.json`);
    const printed: string[] = [];
    for (const entry of settings?.hooks?.PreCompact ?? []) {
      for (const hook of entry.hooks) {
        const path = /^cat '(.+)'$/.exec(hook.command)?.[1];
        const text = path ? this.#fs.text(path) : null;
        if (text !== null) printed.push(text);
      }
    }
    return printed.length > 0 ? printed.join("\n") : null;
  }

  async #hold(turn: Turn, name: string): Promise<void> {
    await new Promise<void>((resolve) => {
      turn.stop = resolve;
      void this.#holds.until(name).then(resolve);
    });
    turn.stop = undefined;
  }

  #memoryDir(): string | null {
    const settings = this.#json<{ autoMemoryDirectory?: string }>(
      `${this.#command.home}/.claude/settings.json`
    );
    return settings?.autoMemoryDirectory ?? null;
  }

  async #remember(path: string, text: string): Promise<void> {
    const dir = this.#memoryDir();
    if (dir) await this.#fs.write(`${dir}/${path}`, text);
  }

  #stateFile(path: string): string {
    return `${this.#command.home}/.claude/projects/${path}`;
  }

  async #forget(path: string): Promise<void> {
    const dir = this.#memoryDir();
    if (dir) await this.#fs.rm(`${dir}/${path}`);
  }

  #seen(turn: Turn): TurnSeen {
    const home = this.#command.home;
    const snapshot = this.#snapshot();
    const keepsSnapshot =
      this.#resumed &&
      flag(this.#command.argv, "--system-prompt-snapshot") !== "off";
    const dir = this.#memoryDir();
    let memory: Record<string, string> | null = null;
    if (dir) {
      memory = {};
      for (const [path, text] of this.#under(dir)) memory[path] = text;
    }
    return {
      lines: turn.lines.map((line) => line.text),
      soul: keepsSnapshot ? (snapshot?.soul ?? null) : this.#soul(),
      servers: keepsSnapshot ? (snapshot?.servers ?? []) : this.#servers(),
      skills: [...this.#under(`${home}/.claude/skills`).keys()].sort(),
      memory,
      history: this.#resumed ? this.#entries().length - 1 : 0
    };
  }

  /** The soul the CLI appends to its system prompt, read from its file. */
  #soul(): string | null {
    const path = flag(this.#command.argv, "--append-system-prompt-file");
    return path ? this.#fs.text(path) : null;
  }

  #servers(): string[] {
    const path = flag(this.#command.argv, "--mcp-config");
    const config = path
      ? this.#json<{ mcpServers?: Record<string, unknown> }>(path)
      : null;
    return Object.keys(config?.mcpServers ?? {}).sort();
  }

  #snapshot(): { soul: string | null; servers: string[] } | undefined {
    const first = this.#entries()[0];
    return first?.type === "snapshot"
      ? (first as unknown as { soul: string | null; servers: string[] })
      : undefined;
  }

  #entries(): Record<string, unknown>[] {
    return (this.#fs.text(this.#file()) ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  /** The conversation's file, where Claude Code keeps it under the home. */
  #file(): string {
    return `${this.#command.home}/.claude/projects/-workspace/${this.#session}.jsonl`;
  }

  async #append(entry: Record<string, unknown>): Promise<void> {
    const path = this.#file();
    const was = this.#fs.text(path) ?? "";
    await this.#fs.write(path, `${was}${JSON.stringify(entry)}\n`);
  }

  /** Files under `dir`, by their path below it. */
  #under(dir: string): Map<string, string> {
    const found = new Map<string, string>();
    for (const path of this.#fs.under(dir))
      found.set(path.slice(dir.length + 1), this.#fs.text(path) ?? "");
    return found;
  }

  #json<T>(path: string): T | null {
    const text = this.#fs.text(path);
    if (text === null) return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  }

  #lifecycle(line: Line, state: string): void {
    this.#say({
      type: "command_lifecycle",
      command_uuid: line.uuid,
      state
    });
  }

  #say(line: Record<string, unknown>): void {
    if (this.#exited) return;
    this.#on.line(JSON.stringify(line));
  }

  #exit(code: number | null, stderr: string): void {
    if (this.#exited) return;
    this.#exited = true;
    this.#record.exits.push({ code, stderr });
    const on = this.#on;
    setTimeout(() => on.exit(code, stderr), 0);
  }
}

function flag(argv: readonly string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
}
