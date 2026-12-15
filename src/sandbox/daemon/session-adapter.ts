import {
  inputText,
  type AdapterContext,
  type AdapterSession,
  type AdapterTurn,
  type ContainerAdapter,
  type ContainerOutcome,
  type ContainerInput,
  type JsonValue
} from "agents/harness/container/daemon";
import type {
  HarnessAsk,
  MemoryWrite,
  MemoryWriteResult
} from "@dynamicagents/agents-core";
import type { NoteData } from "@dynamicagents/agents-core/subagent";
import {
  COMPACT_OPERATION_PREFIX,
  SESSION_HOST,
  SESSION_PATHS
} from "../constants.js";
import {
  encodeSessionEvent,
  type RunPrelude,
  type SessionEvent
} from "../session/wire.js";

/**
 * A long-lived agent CLI as a harness session: one process per session, kept
 * between runs, that takes input while it works.
 *
 * Runtime-agnostic: the process, the disk and the network are handed in, so
 * the specs serve it from a Worker the way an image serves it from Node. What
 * is particular to one CLI is its {@link SessionDriver}.
 *
 * **A run is the lines it wrote.** Each input goes to the CLI as a line of its
 * own, under an id the driver reports back as that line's state. A run
 * ends once every line it wrote is done or cancelled and the CLI has answered
 * at least once: a line written while a turn ends runs as a turn of its own,
 * so the answer before it is not the run's last. That earlier answer reaches
 * the person as text.
 *
 * **The process outlives its runs.** It is respawned, resuming its own
 * conversation, only for a new Definition version or once it has died. Before
 * each run the sandbox hands over the run's prelude, the Definition and
 * memory, which the driver renders into the session's home; after it, memory
 * the CLI changed goes back, each write based on the version it was made from.
 */

/** The session's disk, as the adapter reads and writes it. Absolute paths. */
export interface SessionFs {
  /**
   * Every file under `dir`, at any depth. Empty for a missing directory, and
   * throws on any other failure: a memory commit reads a file missing from
   * the list as deleted.
   */
  files(dir: string): Promise<string[]>;
  stat(path: string): Promise<{ size: number; mtimeMs: number } | null>;
  /** `path`'s bytes from `from` to its end. */
  read(path: string, from?: number): Promise<Uint8Array>;
  /**
   * Write `data` at `offset`, truncating the file there first: `0` replaces
   * it. Makes the directories above it.
   */
  write(
    path: string,
    data: Uint8Array | string,
    offset?: number
  ): Promise<void>;
  /** Remove a file or a tree; a missing one is not an error. */
  rm(path: string): Promise<void>;
}

/** A process the adapter started. */
export interface SessionProcess {
  /** Write one line to its stdin. */
  write(line: string): void;
  /** End it: politely, or at once with `force`. */
  kill(force?: boolean): void;
}

/** Starts a process. Neither callback is called before it returns. */
export type SessionSpawn = (
  command: SessionCommand,
  on: {
    /** One line of stdout, without its newline. */
    line(text: string): void;
    /** It exited; `stderr` is what it wrote last. */
    exit(code: number | null, stderr: string): void;
  }
) => SessionProcess;

/** How the driver launches its CLI. */
export interface SessionCommand {
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  /** The session's home. */
  home: string;
}

/** Where a line the adapter wrote is, as the CLI reports it. */
export type LineState = "queued" | "started" | "completed" | "cancelled";

/** What one stdout line told the adapter. */
export type DriverSignal =
  /** The CLI's own id for its conversation, which a respawn resumes. */
  | { kind: "conversation"; id: string }
  /** A line the adapter wrote moved on. */
  | { kind: "line"; id: string; state: LineState }
  /**
   * A turn answered. `error` when it ended without an answer; `lines`, the
   * lines it answered, when the CLI names them.
   */
  | { kind: "answer"; text: string; error?: string; lines?: readonly string[] }
  /** Something the model said on its way to a tool, for the person, once per `key`. */
  | { kind: "text"; text: string; key: string }
  /** An entry of the run's transcript. */
  | { kind: "note"; note: NoteData }
  /**
   * The model asked the person, through a tool of the CLI's own that returns
   * at once: the run's ask, as `ask_user` records one. `id` is unique in the
   * session.
   */
  | { kind: "ask"; id: string; ask: HarnessAsk }
  | { kind: "log"; level: "info" | "warn" | "error"; message: string };

/** One CLI, as {@link sessionAdapter} drives it. */
export interface SessionDriver {
  /** Reported in the daemon's `hello`, and what the sandbox names as its adapter. */
  readonly id: string;
  readonly version: string;
  /** Who a transcript note says wrote it. */
  readonly label: string;
  /** Under the session's home: kept in the sandbox, so a new container resumes. */
  readonly stateDirs: readonly string[];
  /** Where the CLI keeps memory files, under the home. */
  memoryDir(home: string): string;
  /**
   * Whether a file of the memory directory, by its path below it, is memory
   * the identity keeps. Unset, every file is. One it refuses is the CLI's own
   * machinery: never written, removed or committed by the adapter.
   */
  memoryFiles?(path: string): boolean;
  /** Write what the prelude says into the home: everything but memory, which the adapter writes. */
  render(prelude: RunPrelude, home: string, fs: SessionFs): Promise<void>;
  /** The process for this home, resuming `resume` when given. */
  command(input: {
    home: string;
    prelude: RunPrelude;
    resume?: string;
  }): Omit<SessionCommand, "home">;
  /**
   * Speak to one process, from its start to its exit. A connection that
   * cannot go on kills it, and the next run starts another.
   */
  connect(process: SessionProcess, start: ConnectionStart): DriverConnection;
}

/** What a process was started for. */
export interface ConnectionStart {
  prelude: RunPrelude;
  /** The conversation it resumes. */
  resume?: string;
  /**
   * The conversation it resumes was started or last refreshed on another
   * Definition version. A CLI that reads the soul only when a conversation
   * starts or compacts brings the new one in here, and names the conversation
   * once it has.
   */
  definitionChanged: boolean;
}

/** One process, as the adapter drives it. */
export interface DriverConnection {
  /** Send `text` as one input, its state reported under `id`. */
  input(text: string, id: string): void;
  /** Compact the conversation, as an input reported under `id` that is answered by nothing. */
  compact(id: string): void;
  /**
   * Stop the turn and every input of it still to run. What it returns is said
   * at once: an input it never sent, cancelled.
   */
  interrupt(): DriverSignal[];
  /**
   * The run ended. Work it started that would carry on without it is stopped
   * here; what this returns is said in the run before its end is reported.
   */
  ended(): DriverSignal[];
  /**
   * What one stdout line says. `run` keys its transcript, and is unset between
   * runs, when only `conversation` and `log` signals are taken.
   */
  read(line: string, run: string | undefined): DriverSignal[];
}

export interface SessionAdapterOptions {
  driver: SessionDriver;
  spawn: SessionSpawn;
  fs: SessionFs;
  /** The sandbox's session host, through its intercept. Default the global `fetch`. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /** Where each session's home is made. */
  homes: string;
  /**
   * Make the home and fill in what it lacks from the image's skeleton, before
   * anything is restored or rendered into it.
   */
  seedHome?(home: string): Promise<void>;
  /** How long an interrupted run has to wind down before its process is killed. */
  abortGraceMs?: number;
  /** How often a running run's state directories are kept. */
  syncIntervalMs?: number;
}

/**
 * What the adapter keeps of a session between containers, beside its files:
 * `conversation: null` once the CLI refused to resume the one held, and the
 * Definition version that conversation's soul was applied on.
 */
type StateEntry = {
  kind: "state";
  values: { conversation?: string | null; definition?: string | null };
};

const ABORT_GRACE_MS = 10_000;
const SYNC_INTERVAL_MS = 5_000;
/** Most bytes of one mirrored file in one persisted entry. */
const PIECE_BYTES = 128 * 1024;

/** The session adapter a sandbox image serves. */
export function sessionAdapter(
  options: SessionAdapterOptions
): ContainerAdapter {
  return {
    id: options.driver.id,
    version: options.driver.version,
    capabilities: ["steer", "resume"],
    async open(context) {
      const home = `${options.homes}/${(await sha256(context.session)).slice(0, 32)}`;
      await options.seedHome?.(home);
      const mirror = new FileMirror(options.fs, home, options.driver.stateDirs);
      await mirror.restore(context.restore);
      return new LiveSession(options, context, home, mirror);
    }
  };
}

/** One run: the lines it wrote and what became of them. */
class Run {
  readonly lines = new Map<string, LineState>();
  /** Steered before the lead line was written, so written straight after it. */
  readonly held: string[] = [];
  readonly compaction: boolean;
  /** The latest answer, which is the run's last unless another turn follows. */
  answer: { text: string; error?: string } | undefined;
  answered = 0;
  aborting = false;
  readonly ended: Promise<ContainerOutcome>;
  #end!: (outcome: ContainerOutcome) => void;
  #done = false;

  constructor(
    readonly operationId: string,
    compaction: boolean
  ) {
    this.compaction = compaction;
    this.ended = new Promise((resolve) => (this.#end = resolve));
  }

  get open(): boolean {
    return !this.#done;
  }

  wrote(id: string): void {
    this.lines.set(id, "queued");
  }

  /**
   * Whether every line it wrote has finished and the CLI has answered. A
   * compaction is not answered, so its line finishing is its end.
   */
  settled(): boolean {
    if (this.lines.size === 0) return false;
    if (this.answered === 0 && !this.compaction) return false;
    for (const state of this.lines.values()) {
      if (state !== "completed" && state !== "cancelled") return false;
    }
    return true;
  }

  end(outcome: ContainerOutcome): void {
    if (this.#done) return;
    this.#done = true;
    this.#end(outcome);
  }
}

interface LiveProcess {
  handle: SessionProcess;
  connection: DriverConnection;
  version: string;
  prelude: RunPrelude;
  exited: Promise<void>;
  /** The conversation it was started to resume, if any. */
  resume: string | undefined;
  /** Whether it named its conversation, which a refused resume never does. */
  named: boolean;
}

/** A memory file's content, and the version of it the identity holds. */
interface HeldFile {
  content: string;
  writtenAt: number;
}

class LiveSession implements AdapterSession {
  readonly #options: SessionAdapterOptions;
  readonly #context: AdapterContext;
  readonly #home: string;
  readonly #mirror: FileMirror;
  #conversation: string | undefined;
  /** The Definition version {@link #conversation}'s soul was applied on. */
  #definition: string | undefined;
  #process: LiveProcess | undefined;
  #run: Run | undefined;
  /** The state the sandbox holds: persisted after the files it names. */
  #kept: { conversation?: string; definition?: string };
  /**
   * The memory the identity holds as the home last saw it: the last render's,
   * with this session's own writes since. Unset while no memory is kept.
   */
  #memory: Map<string, HeldFile> | undefined;
  /**
   * Each memory file as the last commit read it, by path. One that differs
   * from it now was written after that commit, and a render leaves it alone.
   * Unset when that commit read nothing.
   */
  #read: Map<string, string> | undefined;
  #closed = false;
  #syncing: Promise<void> = Promise.resolve();

  constructor(
    options: SessionAdapterOptions,
    context: AdapterContext,
    home: string,
    mirror: FileMirror
  ) {
    this.#options = options;
    this.#context = context;
    this.#home = home;
    this.#mirror = mirror;
    for (const entry of context.restore) {
      const state = entry as StateEntry;
      if (state?.kind !== "state") continue;
      const { conversation, definition } = state.values ?? {};
      if (typeof conversation === "string") this.#conversation = conversation;
      else if (conversation === null) this.#conversation = undefined;
      if (typeof definition === "string") this.#definition = definition;
      else if (definition === null) this.#definition = undefined;
    }
    this.#kept = this.#state();
  }

  async run(turn: AdapterTurn): Promise<ContainerOutcome> {
    const text = inputText(turn.input);
    // Known by its operation, never by its text: a person's `/compact` is a run.
    const compaction = turn.operationId.startsWith(COMPACT_OPERATION_PREFIX);
    // Open before the prelude is read, so an input steered meanwhile is held
    // for this run rather than queued behind it.
    const run = new Run(turn.operationId, compaction);
    this.#run = run;
    const abort = () => this.#interrupt(run);
    turn.signal.addEventListener("abort", abort, { once: true });
    const sync = setInterval(
      () => void this.#sync(),
      this.#options.syncIntervalMs ?? SYNC_INTERVAL_MS
    );
    try {
      // A compaction needs no new Definition, only a process to compact.
      const reuse = compaction && this.#process;
      // What the CLI wrote to memory since the last run ended goes back
      // before the identity's is rendered over it, which waits until it has.
      const committed = reuse ? true : await this.#commitMemory();
      const prelude = reuse ? this.#process!.prelude : await this.#pull();
      if (!reuse) await this.#render(prelude, committed);
      if (this.#closed)
        run.end({ status: "unanswered", reason: "the session closed" });
      // One that never named its conversation could not bring it onto its
      // Definition, and the next process tries again.
      if (
        run.open &&
        (this.#process?.version !== prelude.version || !this.#process?.named)
      )
        await this.#spawn(prelude);
      if (turn.signal.aborted) abort();
      if (run.open && !run.aborting) {
        this.#write(run, text);
        for (const steered of run.held.splice(0)) this.#write(run, steered);
      }
      const outcome = await run.ended;
      const process = this.#process;
      if (process) this.#apply(process.connection.ended(), process, run);
      // Whatever the run ended as: what it wrote is kept.
      if (!compaction) await this.#commitMemory();
      return outcome;
    } finally {
      clearInterval(sync);
      turn.signal.removeEventListener("abort", abort);
      if (this.#run === run) this.#run = undefined;
      // A closed session already kept its state, and is not the log's to add to.
      if (!this.#closed) await this.#sync();
    }
  }

  /**
   * Fold `input` into the open run, as a line of its own: `false` while there
   * is no run to take it, one is being stopped, or it is a compaction, which
   * leaves the daemon to queue it. A run never ends with one of its lines
   * unfinished, so an input folded here is always answered by the run.
   */
  steer(input: ContainerInput): boolean {
    const run = this.#run;
    if (!run?.open || run.aborting || run.compaction) return false;
    if (run.lines.size === 0) run.held.push(inputText(input));
    else this.#write(run, inputText(input));
    return true;
  }

  async close(): Promise<void> {
    this.#closed = true;
    const process = this.#process;
    this.#process = undefined;
    process?.handle.kill();
    await process?.exited;
    await this.#sync();
  }

  #write(run: Run, text: string): void {
    const id = crypto.randomUUID();
    run.wrote(id);
    const connection = this.#process!.connection;
    if (run.compaction) connection.compact(id);
    else connection.input(text, id);
  }

  /**
   * Stop the run: the turn, and every line of it still queued. It ends once
   * every line has finished, as any run does; a process that does not wind
   * down in time is killed, and the next run resumes its conversation.
   */
  #interrupt(run: Run): void {
    if (!run.open || run.aborting) return;
    run.aborting = true;
    const process = this.#process;
    if (!process || run.lines.size === 0) {
      run.end({ status: "unanswered", reason: "aborted" });
      return;
    }
    this.#apply(process.connection.interrupt(), process, run);
    setTimeout(() => {
      if (!run.open) return;
      this.#context.log("warn", "an interrupted run did not wind down; killed");
      if (this.#process === process) this.#process = undefined;
      process.handle.kill(true);
      run.end({ status: "unanswered", reason: "aborted" });
    }, this.#options.abortGraceMs ?? ABORT_GRACE_MS);
  }

  async #pull(): Promise<RunPrelude> {
    const response = await this.#fetch(SESSION_PATHS.prelude);
    if (!response.ok)
      throw new Error(
        `the sandbox did not hand over the run's prelude: ${response.status} ${await response.text()}`
      );
    return (await response.json()) as RunPrelude;
  }

  async #fetch(path: string, init?: RequestInit): Promise<Response> {
    const fetcher = this.#options.fetch ?? ((input, i) => fetch(input, i));
    return fetcher(`http://${SESSION_HOST}${path}`, init);
  }

  /**
   * The Definition and the identity's memory, into the home. Memory is
   * reconciled rather than rewritten: a file already as the identity holds it
   * is left alone, so a CLI that watches its memory directory for changes sees
   * only real ones, and what {@link SessionDriver.memoryFiles} refuses is never
   * touched.
   *
   * Without `memory`, the memory the CLI wrote is not committed yet, so it is
   * left as it is, and so is the version the next commit is made from. A file
   * the CLI wrote, created or deleted after the commit before the render read
   * it is left too, for the run's end to commit from the version it was
   * written over: Codex's consolidation writes in the background, so it may
   * land while the prelude is fetched.
   */
  async #render(prelude: RunPrelude, memory: boolean): Promise<void> {
    const fs = this.#options.fs;
    await this.#options.driver.render(prelude, this.#home, fs);
    if (!memory) {
      this.#context.log(
        "warn",
        "the identity's memory is not rendered this run, over what the CLI wrote and could not commit"
      );
      return;
    }
    const dir = this.#options.driver.memoryDir(this.#home);
    const wanted = new Map<string, string>();
    for (const file of prelude.memory ?? []) {
      if (inside(dir, file.path) && this.#memoryFile(file.path))
        wanted.set(file.path, file.content);
    }
    const next: Map<string, HeldFile> | undefined =
      prelude.memory === null
        ? undefined
        : new Map(
            prelude.memory
              .filter((file) => wanted.has(file.path))
              .map((file) => [file.path, file])
          );
    const read = this.#read;
    const present = new Set<string>();
    const since = new Set<string>();
    for (const file of await fs.files(dir)) {
      const path = file.slice(dir.length + 1);
      if (!this.#memoryFile(path)) continue;
      present.add(path);
      const content = new TextDecoder().decode(await fs.read(file));
      if (read && read.get(path) !== content) since.add(path);
      else if (!wanted.has(path)) await fs.rm(file);
      else if (wanted.get(path) === content) wanted.delete(path);
    }
    for (const path of read?.keys() ?? [])
      if (!present.has(path)) since.add(path);
    for (const [path, content] of wanted)
      if (!since.has(path)) await fs.write(inside(dir, path)!, content);
    for (const path of since) {
      const was = this.#memory?.get(path);
      if (was) next?.set(path, was);
      else next?.delete(path);
    }
    this.#memory = next;
  }

  #memoryFile(path: string): boolean {
    return this.#options.driver.memoryFiles?.(path) ?? true;
  }

  /** Memory changed since the home last saw the identity's, back to it: `false` if it could not be. */
  async #commitMemory(): Promise<boolean> {
    try {
      await this.#commitMemoryNow();
      return true;
    } catch (err) {
      this.#context.log("warn", `memory not committed: ${String(err)}`);
      return false;
    }
  }

  /** Each write on the version it was made from. */
  async #commitMemoryNow(): Promise<void> {
    const held = this.#memory;
    this.#read = undefined;
    if (!held) return;
    const fs = this.#options.fs;
    const dir = this.#options.driver.memoryDir(this.#home);
    const now = Date.now();
    const writes: MemoryWrite[] = [];
    const read = new Map<string, string>();
    for (const file of await fs.files(dir)) {
      const path = file.slice(dir.length + 1);
      if (!this.#memoryFile(path)) continue;
      const content = new TextDecoder().decode(await fs.read(file));
      read.set(path, content);
      const was = held.get(path);
      if (was?.content === content) continue;
      writes.push({
        path,
        content,
        writtenAt: now,
        basedOn: was?.writtenAt ?? null
      });
    }
    this.#read = read;
    for (const [path, was] of held) {
      if (!read.has(path))
        writes.push({
          path,
          content: null,
          writtenAt: now,
          basedOn: was.writtenAt
        });
    }
    if (writes.length === 0) return;
    const response = await this.#fetch(SESSION_PATHS.memory, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ writes })
    });
    if (!response.ok)
      throw new Error(`${response.status} ${await response.text()}`);
    const sent = new Map(writes.map((write) => [write.path, write]));
    for (const result of (await response.json()) as MemoryWriteResult[]) {
      const write = sent.get(result.path);
      if (result.applied && write) {
        // The next commit is made from this version.
        if (write.content === null) held.delete(result.path);
        else
          held.set(result.path, {
            content: write.content,
            writtenAt: result.writtenAt ?? write.writtenAt
          });
      } else if (!result.applied) {
        this.#context.log(
          "info",
          `memory ${result.path} not written: ${result.reason ?? "refused"}`
        );
      }
    }
  }

  /** A new process for `prelude`, resuming the conversation the last one had. */
  async #spawn(prelude: RunPrelude): Promise<void> {
    const old = this.#process;
    this.#process = undefined;
    if (old) {
      old.handle.kill();
      await old.exited;
      await this.#sync();
    }
    const driver = this.#options.driver;
    const resume = this.#conversation;
    const definitionChanged =
      resume !== undefined && this.#definition !== prelude.version;
    const command = driver.command({
      home: this.#home,
      prelude,
      ...(resume ? { resume } : {})
    });
    let exited!: () => void;
    const process: LiveProcess = {
      version: prelude.version,
      prelude,
      exited: new Promise<void>((resolve) => (exited = resolve)),
      handle: undefined as unknown as SessionProcess,
      connection: undefined as unknown as DriverConnection,
      resume,
      named: false
    };
    process.handle = this.#options.spawn(
      { ...command, home: this.#home },
      {
        line: (text) => this.#line(text, process),
        exit: (code, stderr) => this.#exited(process, code, stderr, exited)
      }
    );
    process.connection = driver.connect(process.handle, {
      prelude,
      ...(resume ? { resume } : {}),
      definitionChanged
    });
    this.#process = process;
  }

  #exited(
    process: LiveProcess,
    code: number | null,
    stderr: string,
    exited: () => void
  ): void {
    // A process this session already let go of, for a respawn or a close,
    // ends nothing: the run open now is the next process's.
    const current = this.#process === process;
    if (current) this.#process = undefined;
    exited();
    const run = this.#run;
    // A run that has written nothing yet starts a process of its own.
    if (!current || !run?.open || run.lines.size === 0) return;
    if (run.aborting) {
      run.end({ status: "unanswered", reason: "aborted" });
      return;
    }
    const why = stderr.trim().slice(-2_000) || "no output on stderr";
    // Refused before it named a conversation, with an answer saying so: the
    // conversation is gone, and holding on to it would refuse every run.
    if (process.resume !== undefined && !process.named && run.answer?.error) {
      if (this.#conversation === process.resume) this.#conversation = undefined;
      run.end({
        status: "unanswered",
        reason: `the CLI could not resume its conversation, so the next run starts a new one: ${run.answer.error}`
      });
      return;
    }
    run.end({
      status: "unanswered",
      reason: `the CLI exited${code === null ? "" : ` ${code}`} mid-run: ${why}`
    });
  }

  #line(text: string, process: LiveProcess): void {
    const run = this.#run;
    this.#apply(process.connection.read(text, run?.operationId), process, run);
  }

  /** What the CLI said, to the session and to the run open now, then whether that run is over. */
  #apply(
    signals: DriverSignal[],
    process: LiveProcess,
    run: Run | undefined
  ): void {
    for (const signal of signals) {
      if (signal.kind === "conversation") {
        process.named = true;
        // Kept at the next sync, after the files it names.
        this.#conversation = signal.id;
        this.#definition = process.version;
        continue;
      }
      if (signal.kind === "log") {
        this.#context.log(signal.level, signal.message);
        continue;
      }
      if (!run) continue;
      switch (signal.kind) {
        case "line": {
          if (!run.lines.has(signal.id)) break;
          // A turn starting after an answer: that answer was not the run's last.
          if (signal.state === "started" && run.answer && !run.answer.error) {
            if (run.answer.text)
              this.#emit({
                kind: "text",
                text: run.answer.text,
                key: `${run.operationId}:answer:${run.answered}`
              });
            run.answer = undefined;
          }
          run.lines.set(signal.id, signal.state);
          break;
        }
        case "answer":
          // A turn the CLI started itself, from a wakeup or a background task:
          // its result answers none of this run's lines.
          if (signal.lines && !signal.lines.some((id) => run.lines.has(id))) {
            this.#context.log(
              "info",
              "a turn the CLI started itself ended; it is not the run's answer"
            );
            break;
          }
          run.answer = {
            text: signal.text,
            ...(signal.error ? { error: signal.error } : {})
          };
          run.answered += 1;
          break;
        case "text":
          this.#emit({ kind: "text", text: signal.text, key: signal.key });
          break;
        case "note":
          this.#emit({
            kind: "note",
            note: signal.note,
            label: this.#options.driver.label
          });
          break;
        case "ask":
          this.#emit({ kind: "ask", askId: signal.id, ask: signal.ask });
          break;
      }
    }
    if (run?.settled()) {
      const answer = run.answer;
      run.end(
        run.aborting
          ? { status: "unanswered", reason: "aborted" }
          : answer?.error
            ? { status: "unanswered", reason: answer.error }
            : { status: "done", text: answer?.text ?? "" }
      );
    }
  }

  #emit(event: SessionEvent): void {
    this.#context.emit({
      type: "raw",
      value: encodeSessionEvent(event) as JsonValue
    });
  }

  #sync(): Promise<void> {
    this.#syncing = this.#syncing.then(async () => {
      try {
        const entries = await this.#mirror.collect();
        // After the files: a restore never holds a conversation without them.
        const state = this.#state();
        if (
          state.conversation !== this.#kept.conversation ||
          state.definition !== this.#kept.definition
        ) {
          const entry: StateEntry = {
            kind: "state",
            values: {
              conversation: state.conversation ?? null,
              definition: state.definition ?? null
            }
          };
          entries.push(entry as unknown as JsonValue);
        }
        if (entries.length > 0) this.#context.persist(entries);
        this.#kept = state;
      } catch (err) {
        this.#context.log("warn", `state not kept: ${String(err)}`);
      }
    });
    return this.#syncing;
  }

  #state(): { conversation?: string; definition?: string } {
    return {
      ...(this.#conversation ? { conversation: this.#conversation } : {}),
      ...(this.#definition ? { definition: this.#definition } : {})
    };
  }
}

/**
 * The session's state directories, kept in the sandbox as persisted entries
 * and written back, in order, in a new container. A conversation file only
 * grows, so one whose kept bytes are unchanged ships what it gained; one that
 * changed any other way ships whole, and one that is gone ships its removal.
 */
class FileMirror {
  readonly #seen = new Map<
    string,
    { size: number; mtimeMs: number; digest: string }
  >();

  constructor(
    readonly fs: SessionFs,
    readonly home: string,
    readonly dirs: readonly string[]
  ) {}

  async restore(entries: readonly JsonValue[]): Promise<void> {
    for (const dir of this.dirs) {
      const path = inside(this.home, dir);
      if (path) await this.fs.rm(path);
    }
    for (const entry of entries) {
      const file = entry as {
        kind?: unknown;
        path?: unknown;
        offset?: unknown;
        data?: unknown;
      };
      if (typeof file?.path !== "string") continue;
      const path = inside(this.home, file.path);
      if (!path) continue;
      if (file.kind === "removed") await this.fs.rm(path);
      else if (
        file.kind === "file" &&
        typeof file.offset === "number" &&
        typeof file.data === "string"
      )
        await this.fs.write(path, fromBase64(file.data), file.offset);
    }
    for (const file of await this.#files()) {
      const stat = await this.fs.stat(file);
      if (!stat) continue;
      const bytes = await this.fs.read(file);
      this.#seen.set(file, {
        size: bytes.length,
        mtimeMs: stat.mtimeMs,
        digest: await sha256(bytes)
      });
    }
  }

  async collect(): Promise<JsonValue[]> {
    const entries: JsonValue[] = [];
    const files = await this.#files();
    for (const file of files) {
      const stat = await this.fs.stat(file);
      if (!stat) continue;
      const seen = this.#seen.get(file);
      if (seen && seen.size === stat.size && seen.mtimeMs === stat.mtimeMs)
        continue;
      const bytes = await this.fs.read(file);
      // Equal counts: a write between the stat and the read last time left
      // the time behind the bytes already kept.
      const appended =
        seen !== undefined &&
        bytes.length >= seen.size &&
        (await sha256(bytes.subarray(0, seen.size))) === seen.digest;
      const from = appended ? seen.size : 0;
      const path = file.slice(this.home.length + 1);
      if (bytes.length === 0 && !appended)
        entries.push({ kind: "file", path, offset: 0, data: "" });
      for (let at = from; at < bytes.length; at += PIECE_BYTES) {
        entries.push({
          kind: "file",
          path,
          offset: at,
          data: toBase64(bytes.subarray(at, at + PIECE_BYTES))
        });
      }
      this.#seen.set(file, {
        size: bytes.length,
        mtimeMs: stat.mtimeMs,
        digest:
          appended && bytes.length === seen.size
            ? seen.digest
            : await sha256(bytes)
      });
    }
    const present = new Set(files);
    for (const file of [...this.#seen.keys()]) {
      if (present.has(file)) continue;
      entries.push({ kind: "removed", path: file.slice(this.home.length + 1) });
      this.#seen.delete(file);
    }
    return entries;
  }

  async #files(): Promise<string[]> {
    const files: string[] = [];
    for (const dir of this.dirs) {
      const path = inside(this.home, dir);
      if (path) files.push(...(await this.fs.files(path)));
    }
    return files.sort();
  }
}

/** `path` under `root`, or `undefined` for one that climbs out of it. */
function inside(root: string, path: string): string | undefined {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return undefined;
    parts.push(part);
  }
  return parts.length === 0 ? root : `${root}/${parts.join("/")}`;
}

async function sha256(data: string | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    typeof data === "string" ? new TextEncoder().encode(data) : data
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
