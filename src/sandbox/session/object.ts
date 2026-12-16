import type {
  ContainerOperationResult,
  ContainerSessionEvent
} from "agents/harness/container";
import {
  RUN_ABORTED,
  type AskReceipt,
  type Definition,
  type HarnessAddress,
  type HarnessAsk,
  type HarnessEvent,
  type HarnessIdentity,
  type HarnessInput,
  type MemoryWrite,
  type MemoryWriteResult,
  type Receipt,
  type SubmitOptions
} from "@dynamicagents/agents-core";
import {
  SESSION_EVENT_PAGE,
  SessionEventOutbox,
  TASK_RETENTION_MS,
  reportToStub,
  sessionRunsOn,
  type SessionRuns
} from "@dynamicagents/agents-core/harness";
import type { LifecycleJobContext } from "@dynamicagents/agents-core/alarm";
import { COMPACT_INPUT, COMPACT_OPERATION_PREFIX } from "../constants.js";
import { readSessionEvent, type RunPrelude } from "./wire.js";
import { isUnder, normalizeAbsolute, SANDBOX_ROOT } from "../workspace.js";
import { sessionSandboxName } from "../name.js";
import { SandboxObjectBase } from "../object.js";

/**
 * One context's harness session, in a sandbox of its own: core's
 * `HarnessSession` over the container's long-lived CLI, which the daemon's
 * session adapter drives (`../daemon/session-adapter.ts`).
 *
 * **The ledger is core's.** Runs, their events and the push are
 * `SessionRuns` and `SessionEventOutbox` from `/harness`, on this object's
 * SQLite, so a session here settles the way `think`'s does. What this class
 * adds is the mapping: every operation goes to the container as an operation
 * of the same id, delivered to steer, and what the container reports moves the
 * ledger:
 *
 * - an operation the container starts while the run's turn is open was folded
 *   into it (`foldIn`); one it starts with no turn open opens the next turn;
 * - an operation that ends `done` ends its turn, and the run when nothing waits;
 * - one that ends any other way ends the run, once every operation of it the
 *   container still holds is stopped;
 * - the adapter's own events are the run's `text` and `note` events.
 *
 * The listener that does this is registered before anything can attach to the
 * container, and writes synchronously: the harness commits each frame and
 * calls its listeners in the same turn, so a write here lands with the frame's
 * cursor and is never missed nor replayed past. It swallows nothing: an
 * exception in it would be, by the harness. A wake every few seconds while a run
 * is open is the backstop for anything a crash got between.
 *
 * **The scope is this object's.** The first submit records the context and the
 * identity, and is refused unless the object's own name is that context's
 * session for that identity; the tools, the prelude and memory the container
 * reaches through its egress are then this scope, by which sandbox the request
 * came from, never by anything the request says (`./egress.ts`).
 *
 * **Reclaiming keeps the ledger.** The container and the CLI's conversation go,
 * and the next run starts a fresh conversation; the runs, their events and the
 * scope stay, so the event sequence never restarts under the identity's cursor.
 * A session reclaims itself a week after its last use: nothing else holds a
 * list of a context's sessions to sweep.
 *
 * **An idle conversation compacts before its prompt cache lapses**, so the
 * compaction reads it cached, and the next run starts on a short one rather
 * than paying for the whole of it uncached.
 */

/** What a session sandbox is configured with, beside its sandbox config. */
export interface HarnessSessionConfig {
  /** What a compaction keeps, in the deployment's words: handed to every one, the CLI's own included. */
  compactInstructions?: string;
}

/** The context and identity a session runs for, recorded by its first submit. */
interface SessionScope {
  contextId: string;
  reportTo: HarnessAddress;
}

const SCOPE_KEY = "session:scope";
/** The harness session the CLI runs in: made once, kept across reclaims. */
const CONTAINER_SESSION_KEY = "session:container";
/** The Definition last read, so a run whose version is unchanged is not sent it again. */
const DEFINITION_KEY = "session:definition";
/** Whether the CLI has a conversation to compact. */
const CONVERSED_KEY = "session:conversed";
/**
 * When the CLI last reached its model, as near as the session sees: an
 * operation it started, or anything it said. Its prompt cache lives from then.
 */
const CACHE_USED_KEY = "session:cache-used";

/** This class's lifecycle jobs, prefixed as the base's are. */
const JOBS = {
  push: "session:push",
  sync: "session:sync",
  compact: "session:compact",
  reclaim: "session:reclaim"
} as const;

/** How long before its prompt cache lapses an idle conversation compacts: time for the compaction to run. */
const COMPACT_BEFORE_CACHE_ENDS_MS = 5 * 60_000;
/** How long after its last use a session reclaims itself. */
const RECLAIM_IDLE_MS = 7 * 24 * 60 * 60_000;
/** When a reclaim found the session held by something other than a run, how long until it asks again. */
const RECLAIM_RETRY_MS = 60 * 60_000;

/** How often an open run is reconciled with the container. */
const SYNC_MS = 10_000;

/** A file of the workspace, read as the agent, or why not: what core's `artifact_create` takes. */
export type SessionFileRead =
  { ok: true; bytes: Uint8Array } | { ok: false; reason: string };

export abstract class HarnessSessionObject<
  Env extends object = Cloudflare.Env
> extends SandboxObjectBase<Env> {
  protected readonly runs: SessionRuns;
  readonly #outbox: SessionEventOutbox;
  /** The harness session id, once there is one; set before its listener is. */
  #session: string | undefined;
  #opening: Promise<string> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.runs = sessionRunsOn(ctx.storage);
    this.#outbox = new SessionEventOutbox({
      runs: this.runs,
      env: this.env,
      session: () => this.ctx.id.name,
      jobs: this.jobs,
      job: JOBS.push
    });
    void ctx.blockConcurrencyWhile(async () => {
      await this.started;
      const id = ctx.storage.kv.get<string>(CONTAINER_SESSION_KEY);
      if (id !== undefined) await this.#listen(id);
    });
  }

  /**
   * How long the provider keeps this CLI's prompt cache, as its requests ask
   * for it: each CLI's session class declares it beside what makes the CLI ask.
   */
  protected abstract readonly promptCacheMs: number;

  /** What this session is configured with. */
  protected sessionConfig(): HarnessSessionConfig {
    return {};
  }

  /**
   * Run as each run's prelude is read, before anything reaches the model. An
   * override calls `super.beforeRun()`: a class between may admit here.
   */
  protected async beforeRun(): Promise<void> {}

  /** The session's own jobs: a subclass adding its own spreads these into them. */
  protected override sandboxJobs(): Readonly<
    Record<string, (context: LifecycleJobContext) => Promise<void>>
  > {
    return {
      [JOBS.push]: (context) => this.#outbox.run(context),
      [JOBS.sync]: () => this.#sync(),
      [JOBS.compact]: () => this.#idleCompact(),
      [JOBS.reclaim]: () => this.#idleReclaim()
    };
  }

  protected override async busyReason(): Promise<string | undefined> {
    return (
      (await super.busyReason()) ??
      (this.runs.busy() ? "a run is still open" : undefined)
    );
  }

  /**
   * The container and the CLI's conversation go; the ledger and the scope
   * stay. Never `deleteAll`, which would also reset the event sequence's
   * high-water mark, and number new events under ones the identity has read.
   */
  protected override async reclaimStorage(): Promise<void> {
    const id = this.ctx.storage.kv.get<string>(CONTAINER_SESSION_KEY);
    if (id !== undefined) await this.harness.session(id).reset();
    this.ctx.storage.kv.delete(CONVERSED_KEY);
  }

  // --- the session, as core's harness calls it ------------------------------------

  /**
   * Accept an input, and deliver it to the container. Idempotent on
   * `operationId`: one already accepted is delivered again, which the
   * container takes as the same operation.
   */
  async submit(
    contextId: string,
    input: HarnessInput,
    options: SubmitOptions
  ): Promise<Receipt> {
    await this.#admit(contextId, options.reportTo);
    const runId = this.runs.accept({
      operationId: options.operationId,
      text: input.parts.map((part) => part.text).join("\n"),
      metadata: input.metadata ?? {},
      reportTo: options.reportTo
    });
    const landed = runId ?? this.runs.op(options.operationId)?.runId;
    if (landed && this.runs.isRunning(landed)) await this.#deliver(landed);
    return {
      operationId: options.operationId,
      session: this.#name(),
      accepted: runId !== null
    };
  }

  /**
   * Stop the run holding `operationId`, or the busy one. Every operation of it
   * the container holds is aborted, which settles each at once, and the run
   * ends there: what the CLI sends for them afterwards is dropped.
   */
  async abort(operationId?: string): Promise<void> {
    if (operationId !== undefined) this.runs.refuse(operationId);
    const runId =
      operationId === undefined
        ? this.runs.busy()?.runId
        : this.runs.op(operationId)?.runId;
    if (!runId) return;
    // A use: the CLI winds the run down and commits its memory after the
    // ledger has ended it, and an idle stop must not land meanwhile.
    await this.touch();
    this.runs.beginEnd(runId, { status: "unanswered", reason: RUN_ABORTED });
    const state = this.runs.run(runId)?.state;
    if (state === "ending") await this.#finish(runId);
    else if (state === "ended") await this.#outbox.owe();
  }

  /** Record an ask in the running run: what core's tool server calls for `ask_user`. */
  async ask(askId: string, ask: HarnessAsk): Promise<AskReceipt> {
    const run = this.runs.busy();
    if (run?.state !== "running") {
      return { asked: false, reason: "no run is in progress to ask from" };
    }
    if (!this.runs.asked(askId) && this.runs.ask(run.runId, askId, ask)) {
      await this.#outbox.owe();
    }
    return { asked: true };
  }

  async events(query: {
    after: number;
    limit?: number;
  }): Promise<HarnessEvent[]> {
    return this.runs.events(
      query.after,
      Math.min(query.limit ?? SESSION_EVENT_PAGE, SESSION_EVENT_PAGE)
    );
  }

  /**
   * Compact the CLI's conversation, between runs. Started rather than awaited:
   * a compaction takes as long as a turn, and the next input waits for it in
   * the container.
   */
  async compact(): Promise<{ compacted: boolean; reason?: string }> {
    if (this.runs.busy())
      return { compacted: false, reason: "a run is in progress" };
    if (!this.ctx.storage.kv.get(CONVERSED_KEY))
      return { compacted: false, reason: "there is nothing to compact" };
    await this.#compactNow();
    // The idle compaction set at the last run's end would only repeat it.
    await this.jobs.cancel(JOBS.compact);
    return { compacted: true };
  }

  // --- what the container reaches through its egress ------------------------------

  /** The context and identity this session runs for: what core's tools are scoped to. */
  async toolScope(): Promise<{
    agent: HarnessAddress;
    contextId: string;
  } | null> {
    const scope = this.#scope();
    return scope ? { agent: scope.reportTo, contextId: scope.contextId } : null;
  }

  /** A file of the workspace, as the agent reads it, for `artifact_create`'s `path`. */
  async readSessionFile(
    path: string,
    maxBytes: number
  ): Promise<SessionFileRead> {
    const full = normalizeAbsolute(
      path.startsWith("/") ? path : `${SANDBOX_ROOT}/${path}`
    );
    if (full === undefined || !isUnder(full, SANDBOX_ROOT))
      return { ok: false, reason: `${path} is outside ${SANDBOX_ROOT}` };
    const stat = await this.stat(full);
    if (!stat) return { ok: false, reason: `there is no file at ${path}` };
    if (stat.type !== "file")
      return { ok: false, reason: `${path} is not a file` };
    if (stat.size > maxBytes)
      return { ok: false, reason: `${path} is over ${maxBytes} bytes` };
    const bytes = await this.readFile(full);
    if (!bytes) return { ok: false, reason: `there is no file at ${path}` };
    // Again after the read: the file may have grown since its `stat`.
    if (bytes.length > maxBytes)
      return { ok: false, reason: `${path} is over ${maxBytes} bytes` };
    return { ok: true, bytes };
  }

  /**
   * What a run starts from: the Definition and memory, read from the identity
   * now, as the daemon asks for them.
   */
  async runPrelude(): Promise<RunPrelude> {
    const identity = await this.identity();
    await this.beforeRun();
    const held = this.ctx.storage.kv.get<{
      version: string;
      definition: Definition;
    }>(DEFINITION_KEY);
    let snapshot = await identity.harnessSnapshot(held?.version);
    let definition: Definition | undefined =
      snapshot.definition ??
      (held?.version === snapshot.version ? held.definition : undefined);
    if (!definition) {
      snapshot = await identity.harnessSnapshot();
      definition = snapshot.definition;
    }
    if (!definition) throw new Error("the identity handed over no Definition");
    if (snapshot.definition)
      this.ctx.storage.kv.put(DEFINITION_KEY, {
        version: snapshot.version,
        definition
      });
    const { compactInstructions } = this.sessionConfig();
    return {
      version: snapshot.version,
      definition,
      memory: snapshot.memory,
      ...(compactInstructions ? { compactInstructions } : {})
    };
  }

  /** Memory the CLI wrote in a run, to the identity, under this session's name. */
  async commitMemory(writes: MemoryWrite[]): Promise<MemoryWriteResult[]> {
    return (await this.identity()).memoryCommit(this.#name(), writes);
  }

  // --- delivery ---------------------------------------------------------------

  /**
   * Hand every input waiting in a running run to the container, to steer.
   * Checked again after each, so an input whose run ended meanwhile is
   * stopped rather than run with nobody listening.
   */
  async #deliver(runId: string): Promise<void> {
    const waiting = this.runs.queued(runId).filter((op) => !op.internal);
    if (waiting.length === 0) return;
    // First, so a start that fails is tried again by the backstop.
    await this.jobs.push({
      id: JOBS.sync,
      fn: JOBS.sync,
      time: Date.now() + SYNC_MS
    });
    await this.ensureRunning();
    const session = this.harness.session(await this.#open());
    for (const op of waiting) {
      if (this.runs.op(op.operationId)?.state !== "queued") continue;
      await session.submit(op.text, {
        operationId: op.operationId,
        whenBusy: "steer"
      });
      if (!this.runs.isRunning(runId)) await session.abort(op.operationId);
    }
    await this.watchEgress();
  }

  /**
   * An ending run's operations, stopped in the container, then its end. The
   * harness settles an abort at once, so nothing here waits for the CLI.
   */
  async #finish(runId: string): Promise<void> {
    const id = this.#session;
    if (id !== undefined) {
      const session = this.harness.session(id);
      for (const open of await this.harness.pending({ session: id })) {
        if (this.runs.op(open.operationId)?.runId === runId)
          await session.abort(open.operationId);
      }
    }
    if (this.runs.finishEnd(runId)) await this.#ended();
  }

  /**
   * After a run ended: the container forgets what it settled, the ledger what
   * is past keeping, and the next run starts, or the idle compaction and the
   * reclaim are set. A later run's end moves both.
   *
   * The compaction is due before the cache lapses, counted from the CLI's last
   * model call rather than the run's end, which an abort during a long tool
   * call puts well after it. Past that, it is not set: compacting would read
   * the conversation uncached, which is what the next run's own call costs.
   */
  async #ended(): Promise<void> {
    const id = this.#session;
    // `store()` is the harness's own and typed internal: the one way to prune
    // the settled operations it otherwise keeps for good.
    if (id !== undefined) (await this.harness.store()).deleteSettled(id);
    this.runs.sweep(Date.now() - TASK_RETENTION_MS);
    const next = this.runs.startQueued();
    if (next) {
      await this.#deliver(next);
    } else {
      const now = Date.now();
      const compactAt =
        (this.ctx.storage.kv.get<number>(CACHE_USED_KEY) ?? now) +
        this.promptCacheMs -
        COMPACT_BEFORE_CACHE_ENDS_MS;
      if (compactAt > now)
        await this.jobs.push({
          id: JOBS.compact,
          fn: JOBS.compact,
          time: compactAt
        });
      else await this.jobs.cancel(JOBS.compact);
      await this.jobs.push({
        id: JOBS.reclaim,
        fn: JOBS.reclaim,
        time: now + RECLAIM_IDLE_MS
      });
    }
    await this.#outbox.owe();
  }

  // --- what the container reports ----------------------------------------------

  /** The harness session, made on first use, with its listener. */
  #open(): Promise<string> {
    if (this.#session !== undefined) return Promise.resolve(this.#session);
    this.#opening ??= (async () => {
      let id = this.ctx.storage.kv.get<string>(CONTAINER_SESSION_KEY);
      if (id === undefined) {
        id = (await this.harness.sessions.create()).id;
        this.ctx.storage.kv.put(CONTAINER_SESSION_KEY, id);
      }
      await this.#listen(id);
      return id;
    })().finally(() => {
      this.#opening = undefined;
    });
    return this.#opening;
  }

  async #listen(id: string): Promise<void> {
    if (this.#session !== undefined) return;
    this.#session = id;
    const stream = await this.harness.session(id).events();
    stream.start((events) => this.#onEvents(events));
  }

  /** Synchronous, and never throws: see the class's comment. */
  #onEvents(events: readonly ContainerSessionEvent[]): void {
    let owed = false;
    const ended: string[] = [];
    const strays: string[] = [];
    for (const event of events) {
      try {
        switch (event.type) {
          case "operation-start":
            owed = this.#started(event.operationId, strays) || owed;
            break;
          case "operation-end":
            owed = this.#settled(event.result, ended) || owed;
            break;
          case "raw":
            owed = this.#said(event.operationId, event.value) || owed;
            break;
          case "log":
            console.info(`[${this.#label()}] ${event.message}`, {
              level: event.level,
              operationId: event.operationId
            });
            break;
        }
      } catch (err) {
        console.error(`[${this.#label()}] a container event was not applied`, {
          type: event.type,
          err: String(err)
        });
      }
    }
    if (owed || ended.length > 0 || strays.length > 0)
      void this.#afterEvents(owed, ended, strays);
  }

  async #afterEvents(
    owed: boolean,
    ended: readonly string[],
    strays: readonly string[]
  ): Promise<void> {
    try {
      const id = this.#session;
      if (id !== undefined)
        for (const stray of strays) await this.harness.session(id).abort(stray);
      for (const runId of ended) {
        if (this.runs.run(runId)?.state === "ending") await this.#finish(runId);
        else await this.#ended();
      }
      if (owed && ended.length === 0) await this.#outbox.owe();
    } catch (err) {
      console.error(`[${this.#label()}] after a container event`, {
        err: String(err)
      });
    }
  }

  /**
   * The container started `operationId`: into the open turn, or as the next.
   * One of a run that is ending or ended is a stray, stopped.
   */
  #started(operationId: string, strays: string[]): boolean {
    const op = this.runs.op(operationId);
    if (!op) return false;
    const run = this.runs.run(op.runId);
    if (run?.state !== "running") {
      strays.push(operationId);
      return false;
    }
    const taken = run.turnOpen
      ? this.runs.foldIn(run.runId, operationId)
      : this.runs.takeTurn(run.runId, [operationId]) !== null;
    if (taken) this.ctx.storage.kv.put(CACHE_USED_KEY, Date.now());
    if (taken && !run.turnOpen) this.ctx.storage.kv.put(CONVERSED_KEY, true);
    return taken;
  }

  /**
   * The container settled `result.operationId`, and every operation folded
   * with it the same way. `done` ends the turn; anything else, the run.
   */
  #settled(result: ContainerOperationResult, ended: string[]): boolean {
    const op = this.runs.op(result.operationId);
    if (!op) return false;
    const run = this.runs.run(op.runId);
    if (!run) return false;
    if (result.status === "done") {
      if (run.state !== "running" || !run.turnOpen || op.turn !== run.turns)
        return false;
      const next = this.runs.endTurn(run.runId, run.turns, result.text ?? "");
      if (next === "done") ended.push(run.runId);
      return next !== null;
    }
    if (
      this.runs.beginEnd(run.runId, {
        status: "unanswered",
        reason: result.reason ?? "unanswered"
      })
    ) {
      ended.push(run.runId);
      return true;
    }
    return false;
  }

  /**
   * What the adapter said in its run: for the person, for the transcript, or
   * a question the CLI's own tool asked, recorded as {@link ask} records one.
   */
  #said(operationId: string | null, value: unknown): boolean {
    const said = readSessionEvent(value);
    if (!said || operationId === null) return false;
    const runId = this.runs.op(operationId)?.runId;
    if (!runId || !this.runs.isRunning(runId)) return false;
    this.ctx.storage.kv.put(CACHE_USED_KEY, Date.now());
    if (said.kind === "ask") {
      return this.runs.ask(runId, said.askId, said.ask);
    } else if (said.kind === "text") {
      this.runs.text(runId, said.text, said.key);
    } else {
      this.runs.note(runId, {
        key: said.note.key,
        label: said.label,
        text: said.note.text,
        ...(said.note.detail ? { detail: said.note.detail } : {}),
        at: said.note.at ?? Date.now()
      });
    }
    return true;
  }

  // --- the backstops ------------------------------------------------------------

  /**
   * While a run is open: deliver what waits again, end what is ending, and
   * settle a turn whose operations the container settled without the listener
   * hearing. The container takes a delivery it already holds as the same one.
   */
  async #sync(): Promise<void> {
    for (const runId of this.runs.ending()) await this.#finish(runId);
    // A run left queued behind one that ended: what a cut between one run's
    // end and the next one's start leaves.
    const next = this.runs.startQueued();
    if (next) await this.#deliver(next);
    const run = this.runs.busy();
    if (run?.state !== "running") return;
    const id = this.#session;
    if (id === undefined) {
      await this.#deliver(run.runId);
      return;
    }
    const session = this.harness.session(id);
    const pending = async () =>
      new Set(
        (await this.harness.pending({ session: id })).map((p) => p.operationId)
      );
    const held = await pending();
    const ended: string[] = [];
    const strays: string[] = [];
    let owed = false;
    for (const op of this.runs.queued(run.runId)) {
      if (op.internal || held.has(op.operationId)) continue;
      const receipt = await session.submit(op.text, {
        operationId: op.operationId,
        whenBusy: "steer"
      });
      // Refused as one the container holds: open since `held` was read, the
      // listener hears it; settled, waiting returns at once. Never waited on
      // open, which would hold every other job for the turn.
      if (receipt.accepted || (await pending()).has(op.operationId)) continue;
      const result = await session.wait(op.operationId);
      owed = this.#started(op.operationId, strays) || owed;
      owed = this.#settled(result, ended) || owed;
    }
    const now = this.runs.run(run.runId);
    if (now?.state === "running" && now.turnOpen) {
      const ops = this.runs.turnOps(now.runId, now.turns);
      const open = ops.length > 0 ? await pending() : held;
      if (ops.length > 0 && !ops.some((op) => open.has(op.operationId))) {
        owed =
          this.#settled(await session.wait(ops[0]!.operationId), ended) || owed;
      }
    }
    await this.#afterEvents(owed, ended, strays);
    if (this.runs.busy())
      await this.jobs.push({
        id: JOBS.sync,
        fn: JOBS.sync,
        time: Date.now() + SYNC_MS
      });
  }

  /** The conversation compacted after a quiet spell, if it is still quiet. */
  async #idleCompact(): Promise<void> {
    if (this.runs.busy() || !this.ctx.storage.kv.get(CONVERSED_KEY)) return;
    await this.#compactNow();
  }

  /**
   * The session emptied a week after its last use. A use since the job was set,
   * such as an idle compaction, moves it a week from that use; a hold other
   * than a run, such as a deployment's, asks again later. An open run's end
   * sets it again.
   */
  async #idleReclaim(): Promise<void> {
    const { reclaimed, idleMs } = await this.reclaimIfIdle(RECLAIM_IDLE_MS);
    if (reclaimed || this.runs.busy()) return;
    await this.jobs.push({
      id: JOBS.reclaim,
      fn: JOBS.reclaim,
      time:
        Date.now() +
        (idleMs < RECLAIM_IDLE_MS ? RECLAIM_IDLE_MS - idleMs : RECLAIM_RETRY_MS)
    });
  }

  /**
   * A compaction is the container's own operation, not one of the ledger's: it
   * adds no run and no event, and the listener passes it by.
   */
  async #compactNow(): Promise<void> {
    await this.ensureRunning();
    await this.harness.session(await this.#open()).submit(COMPACT_INPUT, {
      operationId: `${COMPACT_OPERATION_PREFIX}${crypto.randomUUID()}`,
      whenBusy: "followUp"
    });
    await this.watchEgress();
  }

  // --- scope ----------------------------------------------------------------------

  /**
   * Record the scope on the first submit, refusing one this object is not the
   * session of; refuse any later submit for another.
   */
  async #admit(contextId: string, reportTo: HarnessAddress): Promise<void> {
    if (!reportTo?.binding || !reportTo.name)
      throw new Error(
        "submit names no reportTo: the object this session's events go to"
      );
    const held = this.#scope();
    if (held) {
      if (
        held.contextId !== contextId ||
        held.reportTo.name !== reportTo.name ||
        held.reportTo.binding !== reportTo.binding
      )
        throw new Error(
          `this session runs context ${held.contextId} for ${held.reportTo.binding} ${held.reportTo.name}`
        );
      return;
    }
    if (this.ctx.id.name !== (await sessionSandboxName(reportTo, contextId)))
      throw new Error(
        `this sandbox is not the session of context ${contextId} for ${reportTo.name}`
      );
    this.ctx.storage.kv.put(SCOPE_KEY, { contextId, reportTo });
  }

  #scope(): SessionScope | undefined {
    return this.ctx.storage.kv.get<SessionScope>(SCOPE_KEY);
  }

  /**
   * The identity this session reports to, as its stub. A subclass that calls
   * RPCs of its deployment's own step agent names that class's shape as `I`.
   */
  protected async identity<
    I extends HarnessIdentity = HarnessIdentity
  >(): Promise<I> {
    const scope = this.#scope();
    if (!scope) throw new Error("this session has run nothing yet");
    return reportToStub<I>(this.env, scope.reportTo);
  }

  #name(): string {
    const name = this.ctx.id.name;
    if (name === undefined)
      throw new Error("a session sandbox is reached by name");
    return name;
  }

  #label(): string {
    return `session ${this.ctx.id.name ?? this.ctx.id.toString()}`;
  }
}
