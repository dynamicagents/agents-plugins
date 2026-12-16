import { DurableObject } from "cloudflare:workers";
import {
  ContainerHarness,
  containerAgent,
  type ContainerEgressBinding,
  type ContainerInstance
} from "agents/harness/container";
import { sha256Hex } from "@dynamicagents/agents-core";
import {
  installLifecycle,
  type GuardedLifecycle,
  type LifecycleJobContext,
  type LifecycleJobs
} from "@dynamicagents/agents-core/alarm";
import {
  DirectoryBackup,
  Files,
  type DirectoryBackupGatewayBinding,
  type DirectoryBackupRecord
} from "@cloudflare/sandbox";
import {
  asAgent,
  asUser,
  AGENT_GID,
  AGENT_UID,
  shellQuote,
  type SandboxUser
} from "./agent-exec.js";
import { deriveAdvisories, type SandboxAdvisory } from "./advisory.js";
import {
  egressPlan,
  type EgressPlan,
  type SandboxEgressRule
} from "./egress.js";
import { humanMs } from "./format.js";
import { TRUST_CA_COMMAND } from "./ca-trust.js";
import {
  CONTROL_SESSION,
  CONTROL_WAKE,
  EGRESS_READY,
  RUN_DIR
} from "./constants.js";
import { isUnder, SANDBOX_ROOT } from "./workspace.js";
import {
  DEFAULT_INSTALL_PLAN,
  installFingerprint,
  resolveInstallCommand,
  type InstallPlan,
  type InstallProbe,
  type InstallState
} from "./install-plan.js";

/**
 * A Durable Object driving one container through `agents`' `ContainerHarness`.
 *
 * The checkout is the container's own disk. The object holds the durable
 * record — sessions, operations, the transcript, each CLI's resume files — and
 * dials the daemon in the container; the container never dials back. What the
 * harness does not do is closed here, from outside it, and each rule below
 * names what it closes. The approach is measured in the harness spike's
 * `RESULTS.md`; the whole contract is in this subpath's README.
 */

/** The harness's own workspace-snapshot record: read at its next start. Pinned by the contract spec. */
const HARNESS_WORKSPACE_KEY = "container-harness:workspace";

const RUNTIME_READY_KEY = "sandbox:runtime-ready";
const CHECKPOINT_KEY = "sandbox:checkpoint";
const INSTALL_KEY = "sandbox:install";
const INSTALL_ARMED_KEY = "sandbox:install-armed";
const INSTALL_QUEUE_KEY = "sandbox:install-queue";
/** An install has finished since the last checkpoint, which the queue's end owes it. */
const CHECKPOINT_OWED_KEY = "sandbox:checkpoint-owed";
const LAST_USED_KEY = "sandbox:last-used";

const IDLE_STOP_MS = 5 * 60_000;
/** The harness's own stop is a backstop behind {@link IDLE_STOP_MS}: its longest allowed window. */
const HARNESS_IDLE_MS = 6 * 3_600_000 - 2 * 60_000;
const EGRESS_WATCH_MS = 10_000;
const INSTALL_POLL_MS = 15_000;
/** Past its deadline by this much with no exit written, an install was killed before it could write one. */
const INSTALL_GRACE_MS = 60_000;
/**
 * One marker per checkout whose files are on this disk, on the root filesystem
 * a snapshot keeps. A directory proves nothing: `/workspace` is in every image.
 */
const CHECKOUT_MARKS = "/var/lib/da/checkouts";
/**
 * Per checkout, what its last finished install was for and which
 * `node_modules` it made, on the same disk: it goes with that disk into a
 * snapshot, and into another sandbox seeded from one.
 */
const INSTALL_MARKS = "/var/lib/da/installs";

export interface SandboxObjectConfig {
  /** Log prefix. */
  label: string;
  /** The adapter the daemon in {@link image} serves sessions with. */
  adapter: string;
  /** The image to start: a key of `ctx.container.images`. Default `app`. */
  image?: string;
  instance: ContainerInstance;
  /**
   * Non-secret environment for every command the agent runs — an `exec`, an
   * install, a CLI turn — under its own. No key a rule's `env` sets.
   */
  env?: Readonly<Record<string, string>>;
  egress: {
    /** `ctx.exports.<Entrypoint>`: the consumer's entrypoint, calling `sandboxEgress` with {@link rules}. */
    entrypoint: ContainerEgressBinding;
    /** The `env` binding this class is reached by, so a rule's handler can reach the sandbox a request came from. */
    self: string;
    /** What the container may reach, each declared by the plugin that needs it (`./egress.ts`). */
    rules: readonly SandboxEgressRule[];
  };
  installPlan: InstallPlan;
  /** Where checkouts are backed up before every stop. Without it an image change loses unpushed work. */
  backups?: {
    binding: string;
    prefix?: string;
    gateway: DirectoryBackupGatewayBinding;
  };
  /** How long after its last use a container is backed up and stopped. */
  idleStopMs?: number;
  /** An `env` binding whose value unlocks {@link SandboxObjectBase.debug}. Absent: no debug RPC. */
  debugSecretBinding?: string;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CheckoutRecord {
  dir: string;
  kind: "repo" | "scratch";
  repo?: string;
}

export interface SnapshotSeed {
  key: string;
  snapshot: { id: string };
}

/**
 * What the object wakes for, each a host job under its own id, so pushing the id
 * again moves it. Prefixed because a job id is unique across every owner on the
 * lifecycle, the harness included; `@dynamicagents/agents-core/alarm` says why.
 */
const WAKES = {
  sandboxIdle: "sandbox:idle",
  egressWatch: "sandbox:egress-watch",
  installPoll: "sandbox:install-poll"
} as const;

type Wake = keyof typeof WAKES;

export abstract class SandboxObjectBase<
  Env extends object = Cloudflare.Env
> extends DurableObject<Env> {
  protected abstract sandboxConfig(): SandboxObjectConfig;

  /** The object's container. A seam so specs can hand in a fake one. */
  protected containerFor(ctx: DurableObjectState): Container {
    if (!ctx.container) {
      throw new Error(
        "this object has no container: give its class a `containers` entry"
      );
    }
    return ctx.container;
  }

  readonly #cfg: SandboxObjectConfig;
  readonly #egress: EgressPlan;
  readonly #container: Container;
  readonly #harness: ContainerHarness;
  readonly #wake: GuardedLifecycle<Env>;
  /** What each wake runs. Keyed by every {@link Wake}, so one with no handler does not compile. */
  readonly #wakes: Record<Wake, () => Promise<void>>;
  #runtimePreparing: Promise<void> | undefined;
  /** Commands, file calls and submissions under way: each holds the container up. */
  #running = 0;
  /** A stop under way. Work that would start the container waits it out. */
  #stopping: Promise<unknown> | undefined;
  /** Reclaimed: its storage is gone, and this instance is about to be. */
  #gone = false;
  readonly #started: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#cfg = this.sandboxConfig();
    this.#egress = egressPlan(
      this.#cfg.egress.rules,
      ctx.id.name === undefined
        ? undefined
        : `${this.#cfg.egress.self}/${ctx.id.name}`
    );
    const clash = Object.keys(this.#cfg.env ?? {}).filter((key) =>
      Object.hasOwn(this.#egress.env, key)
    );
    if (clash.length > 0)
      throw new Error(
        `[${this.#cfg.label}] env sets ${clash.join(", ")}, which an egress rule sets`
      );
    this.#container = this.containerFor(ctx);
    this.#harness = new ContainerHarness({
      container: this.#container,
      agent: containerAgent({
        image: this.#image(),
        adapter: this.#cfg.adapter,
        // The daemon's environment, which each CLI turn inherits.
        env: { ...this.#cfg.env, ...this.#egress.env },
        egress: [...this.#egress.http]
      }),
      egress: this.#cfg.egress.entrypoint,
      instance: this.#cfg.instance,
      idleTimeoutMs: HARNESS_IDLE_MS,
      onContainerLost: "fail"
    });
    this.#wake = installLifecycle<Env>(this);
    this.#wake.lifecycle.use(this.#harness);
    this.#wakes = {
      sandboxIdle: () => this.#onIdle(),
      egressWatch: () => this.#onEgressWatch(),
      installPoll: () => this.#onInstallPoll()
    };
    /**
     * Started here rather than on first use. A request that wakes a fresh
     * instance and reaches the container without starting the harness's
     * lifecycle leaves it with no inactivity timeout — `onStart` is what re-arms
     * it — and it stops within seconds of the object going quiet (observed). An
     * egress rule reaching it through `call.sandbox()` wakes the object exactly
     * like that.
     */
    this.#started = ctx.blockConcurrencyWhile(async () => {
      this.#migrate();
      await this.#wake.start();
    });
  }

  /** Move a wake to `at`, in epoch ms, replacing wherever it stood. */
  async #arm(wake: Wake, at: number): Promise<void> {
    await this.#wake.jobs.push({ id: WAKES[wake], fn: wake, time: at });
  }

  async #disarm(wake: Wake): Promise<void> {
    await this.#wake.jobs.cancel(WAKES[wake]);
  }

  // --- what a subclass builds on ---------------------------------------------

  /** Settled once the lifecycle has started, inside the constructor's `blockConcurrencyWhile`. */
  protected get started(): Promise<void> {
    return this.#started;
  }

  /** The harness driving this object's container. */
  protected get harness(): ContainerHarness {
    return this.#harness;
  }

  /** The object's lifecycle jobs, for a subclass's own, which {@link sandboxJobs} answers. */
  protected get jobs(): LifecycleJobs {
    return this.#wake.jobs;
  }

  /**
   * A subclass's own jobs, by `fn`: what {@link onJob} runs for a job none of
   * this class's wakes answers. Prefixed, as this class's are, because a job
   * id is unique across the whole lifecycle.
   */
  protected sandboxJobs(): Readonly<
    Record<string, (context: LifecycleJobContext) => Promise<void>>
  > {
    return {};
  }

  /**
   * Look for a container the harness started on its own while work is open,
   * as a submission does (see `#onEgressWatch`).
   */
  protected async watchEgress(): Promise<void> {
    await this.#arm("egressWatch", Date.now() + EGRESS_WATCH_MS);
  }

  /**
   * A wake come due. Public because the lifecycle finds it by name.
   *
   * A failure is logged here because nothing else reports it: the lifecycle
   * retries within the alarm and then deletes the job without a word.
   */
  async onJob(context: LifecycleJobContext): Promise<void> {
    const { job, attempt } = context;
    const theirs = this.sandboxJobs();
    const run = Object.hasOwn(this.#wakes, job.fn)
      ? this.#wakes[job.fn as Wake]
      : Object.hasOwn(theirs, job.fn)
        ? () => theirs[job.fn]!(context)
        : undefined;
    if (!run) {
      console.error(`[${this.#cfg.label}] a job no wake answers to`, {
        id: this.ctx.id.toString(),
        job: job.id,
        fn: job.fn
      });
      return;
    }
    try {
      await run();
    } catch (err) {
      console.error(`[${this.#cfg.label}] a wake failed`, {
        id: this.ctx.id.toString(),
        wake: job.fn,
        attempt,
        err: String(err)
      });
      throw err;
    }
  }

  #image(): string {
    const key = this.#cfg.image ?? "app";
    const image = this.#container.images[key];
    if (!image) throw new Error(`[${this.#cfg.label}] no image named ${key}`);
    return image;
  }

  /** What the harness keys its workspace snapshot on, for a custom image. */
  #snapshotKey(): string {
    return `image:${this.#image()}`;
  }

  #migrate(): void {
    const sql = this.ctx.storage.sql;
    // A sandbox no longer runs a CLI per run: a session sandbox
    // (`./session/object.ts`) keeps its runs on core's ledger.
    sql.exec("DROP TABLE IF EXISTS sandbox_runs");
    sql.exec("DROP TABLE IF EXISTS sandbox_operations");
    sql.exec(`CREATE TABLE IF NOT EXISTS sandbox_checkouts (
      dir TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      repo TEXT,
      backup TEXT,
      noted_at INTEGER NOT NULL
    )`);
  }

  // --- the container ---------------------------------------------------------

  /**
   * The container, running and ready for a command or a CLI turn.
   *
   * A stopped one is started by a `control:wake` prompt on the root session,
   * which the daemon answers without a CLI: the harness starts containers only
   * for a prompt. Then, once per container, the egress the harness does not
   * register, and any checkout an image change left behind.
   */
  async ensureRunning(): Promise<{ runtimeId: string }> {
    await this.#touch();
    if (!this.#container.running) {
      const woke = await this.#harness
        .session(CONTROL_SESSION)
        .prompt(CONTROL_WAKE);
      if (woke.status !== "done") {
        throw new Error(
          `[${this.#cfg.label}] the container did not start: ${woke.reason ?? "no reason given"}`
        );
      }
    }
    const runtimeId = await this.#prepareRuntime();
    return { runtimeId };
  }

  /** What only a new container needs, done once per runtime id. */
  async #prepareRuntime(): Promise<string> {
    const { runtimeId } = await this.#harness.container();
    if (!runtimeId)
      throw new Error(
        `[${this.#cfg.label}] the harness has no container on record`
      );
    if ((await this.ctx.storage.get<string>(RUNTIME_READY_KEY)) === runtimeId)
      return runtimeId;
    this.#runtimePreparing ??= this.#prepare(runtimeId).finally(() => {
      this.#runtimePreparing = undefined;
    });
    await this.#runtimePreparing;
    return runtimeId;
  }

  async #prepare(runtimeId: string): Promise<void> {
    const container = this.#container;
    await this.#rootExec([
      "sh",
      "-c",
      `mkdir -p ${RUN_DIR} && chown ${AGENT_UID}:${AGENT_GID} ${RUN_DIR}`
    ]);
    const https = this.#egress.https;
    if (https.length > 0) {
      const fetcher = this.#cfg.egress.entrypoint({
        props: { routes: [...https] }
      });
      for (const route of https)
        await container.interceptOutboundHttps(route.host, fetcher);
      const trust = await this.#rootExec(["sh", "-c", TRUST_CA_COMMAND]);
      if (!/^TRUSTED$/m.test(trust.stdout)) {
        throw new Error(
          `[${this.#cfg.label}] the interception CA was not trusted: ${trust.stdout.trim()}`
        );
      }
    }
    await this.#restoreMissing();
    // As the agent, whose directory it is: a write as root would follow a
    // symlink the agent left there. A marker the agent forges only starts its
    // own CLI early.
    await this.#agentExec([
      "sh",
      "-c",
      `printf %s ${shellQuote(runtimeId)} > ${EGRESS_READY}`
    ]);
    await this.ctx.storage.put(RUNTIME_READY_KEY, runtimeId);
  }

  /**
   * The harness starts containers on its own too — a follow-up after a lost one,
   * a snapshot retry — and nothing here is told. While a run is open, this looks
   * again every few seconds, so a CLI waiting on {@link EGRESS_READY} is not
   * left to its timeout.
   */
  async #onEgressWatch(): Promise<void> {
    if ((await this.#harness.pending()).length === 0) return;
    if (this.#container.running)
      await this.#prepareRuntime().catch((err: unknown) => {
        console.warn(`[${this.#cfg.label}] could not prepare a new container`, {
          id: this.ctx.id.toString(),
          err: String(err)
        });
      });
    await this.#arm("egressWatch", Date.now() + EGRESS_WATCH_MS);
  }

  /** A command as the agent, with no capabilities: the host's `env`, its own over that, and every egress rule's over both. */
  async exec(
    argv: readonly string[],
    options: {
      cwd?: string;
      env?: Readonly<Record<string, string>>;
      timeoutMs?: number;
    } = {}
  ): Promise<ExecResult> {
    await this.ensureRunning();
    return this.#run(
      asAgent(
        argv,
        { ...this.#cfg.env, ...options.env, ...this.#egress.env },
        options.cwd
      ),
      options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}
    );
  }

  /**
   * A command as `user`, an unprivileged user the image creates other than the
   * agent, for work whose files and processes the agent's own must not reach:
   * a process of the agent's can then neither read that user's private files
   * nor its environment, nor trace it. Otherwise as {@link exec}: the host's
   * `env`, its own over that, and every egress rule's over both.
   */
  protected async execAs(
    user: SandboxUser,
    argv: readonly string[],
    options: {
      cwd?: string;
      env?: Readonly<Record<string, string>>;
      timeoutMs?: number;
    } = {}
  ): Promise<ExecResult> {
    if (user.uid === AGENT_UID)
      throw new Error(
        `execAs runs as a user other than the agent, not ${user.name}; the agent's commands go through exec`
      );
    // Built first, so a refused user starts no container.
    const command = asUser(
      user,
      argv,
      { ...this.#cfg.env, ...options.env, ...this.#egress.env },
      options.cwd
    );
    await this.ensureRunning();
    return this.#run(
      command,
      options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}
    );
  }

  /** `work`, counted as running, so no stop starts under it. */
  async #hold<T>(work: () => Promise<T>): Promise<T> {
    this.#running += 1;
    try {
      return await work();
    } finally {
      this.#running -= 1;
    }
  }

  /** Wait out a stop in progress. */
  async #admit(): Promise<void> {
    while (this.#stopping) await this.#stopping.catch(() => undefined);
    if (this.#gone)
      throw new Error(
        `[${this.#cfg.label}] this sandbox was just reclaimed: call it again`
      );
  }

  /**
   * `stop`, with no other stop beside it and new work held until it is done.
   * The check-then-set has no `await` between, so two cannot both pass.
   */
  async #exclusive<T>(stop: () => Promise<T>): Promise<T> {
    while (this.#stopping) await this.#stopping.catch(() => undefined);
    const run = stop();
    this.#stopping = run;
    try {
      return await run;
    } finally {
      if (this.#stopping === run) this.#stopping = undefined;
    }
  }

  /**
   * Why the container may not stop now, if it may not. A subclass adds what
   * its own work holds open.
   */
  protected async busyReason(): Promise<string | undefined> {
    if ((await this.#harness.pending()).length > 0)
      return "a run is still open";
    if (this.#running > 0) return "a command is still running";
    const install = await this.ctx.storage.get<InstallState>(INSTALL_KEY);
    if (install?.state === "running") return "an install is still running";
    return undefined;
  }

  async #rootExec(argv: readonly string[]): Promise<ExecResult> {
    return this.#run(argv, {});
  }

  /**
   * As the agent, in a container already running. Anything that reads or
   * writes a path the agent controls goes through here, never as root.
   */
  async #agentExec(argv: readonly string[]): Promise<ExecResult> {
    return this.#run(asAgent(argv), {});
  }

  /**
   * `argv` as the container's exec starts it, which is as root. No environment
   * is passed here: an agent's travels in its argv, after the drop
   * (`./agent-exec.ts`).
   */
  async #run(
    argv: readonly string[],
    options: { timeoutMs?: number }
  ): Promise<ExecResult> {
    return this.#hold(async () => {
      // No `cwd`: see `./agent-exec.ts`.
      const process = await this.#container.exec([...argv], {
        ...(options.timeoutMs
          ? { signal: AbortSignal.timeout(options.timeoutMs) }
          : {}),
        stdout: "pipe",
        stderr: "pipe"
      });
      const output = await process.output();
      const decode = (bytes: ArrayBuffer) => new TextDecoder().decode(bytes);
      return {
        exitCode: output.exitCode,
        stdout: decode(output.stdout),
        stderr: decode(output.stderr)
      };
    });
  }

  // --- files -----------------------------------------------------------------

  #files(): Files {
    return new Files(this.#container);
  }

  #confine(path: string): string {
    if (!isUnder(path, SANDBOX_ROOT)) {
      throw new Error(
        `${path} is outside ${SANDBOX_ROOT}, which is all a sandbox serves`
      );
    }
    return path;
  }

  async readFile(path: string): Promise<Uint8Array | null> {
    this.#confine(path);
    await this.ensureRunning();
    return this.#hold(async () => {
      try {
        const response = await this.#files().readFile(path, {
          user: `${AGENT_UID}:${AGENT_GID}`
        });
        return new Uint8Array(await response.arrayBuffer());
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    });
  }

  async writeFile(path: string, content: Uint8Array | string): Promise<void> {
    this.#confine(path);
    await this.ensureRunning();
    await this.#hold(() =>
      this.#files().writeFile(path, content, {
        user: `${AGENT_UID}:${AGENT_GID}`
      })
    );
  }

  async stat(path: string): Promise<{
    type: string;
    size: number;
    modifiedAt: number;
    mode: number;
  } | null> {
    this.#confine(path);
    await this.ensureRunning();
    return this.#hold(async () => {
      try {
        const stat = await this.#files().stat(path, {
          user: `${AGENT_UID}:${AGENT_GID}`
        });
        return {
          type: stat.type,
          size: Number(stat.size),
          modifiedAt: stat.modifiedAt.getTime(),
          // Reported because the file tools' own contract asks for one, and
          // the container knows it. Nothing can set it back: the sandbox's
          // write takes no mode.
          mode: stat.mode
        };
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    });
  }

  async readDir(path: string): Promise<{ name: string; type: string }[]> {
    this.#confine(path);
    await this.ensureRunning();
    return this.#hold(async () =>
      (
        await this.#files().readDirectory(path, {
          user: `${AGENT_UID}:${AGENT_GID}`
        })
      ).map((entry) => ({ name: entry.name, type: entry.type }))
    );
  }

  async mkdir(path: string): Promise<void> {
    this.#confine(path);
    await this.ensureRunning();
    await this.#hold(() =>
      this.#files().mkdir(path, {
        recursive: true,
        user: `${AGENT_UID}:${AGENT_GID}`
      })
    );
  }

  async rm(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    this.#confine(path);
    await this.ensureRunning();
    await this.#hold(() =>
      this.#files().remove(path, {
        force: true,
        ...(options.recursive ? { recursive: true } : {}),
        user: `${AGENT_UID}:${AGENT_GID}`
      })
    );
  }

  // --- snapshots and backups ---------------------------------------------------

  /**
   * Snapshot the container now, as the start the harness will make next.
   *
   * The harness snapshots only when it stops a container, so one that dies mid-run
   * starts from whatever it last stopped as. Writing its record is what makes a
   * checkpoint the next start; the contract spec pins that it reads it.
   */
  async checkpoint(): Promise<SnapshotSeed | undefined> {
    if (!this.#container.running) return undefined;
    const snapshot = await this.#container.snapshotContainer({
      name: `checkpoint-${Date.now()}`
    });
    const seed: SnapshotSeed = {
      key: this.#snapshotKey(),
      snapshot: { id: snapshot.id }
    };
    await this.ctx.storage.put(HARNESS_WORKSPACE_KEY, {
      ...seed,
      usedAt: Date.now()
    });
    await this.ctx.storage.put(CHECKPOINT_KEY, seed);
    return seed;
  }

  /** The last checkpoint, for another sandbox of this class to start from. */
  async snapshotRecord(): Promise<SnapshotSeed | undefined> {
    return this.ctx.storage.get<SnapshotSeed>(CHECKPOINT_KEY);
  }

  /**
   * Start this sandbox's next container from another's checkpoint.
   *
   * Refused while it runs — the record is read at a start — and for a snapshot
   * of another image, which a container cannot start from.
   */
  async seedFrom(
    seed: SnapshotSeed
  ): Promise<{ seeded: boolean; reason?: string }> {
    await this.#touch();
    if (this.#container.running)
      return { seeded: false, reason: "the container is running" };
    if (seed.key !== this.#snapshotKey()) {
      return { seeded: false, reason: "the snapshot is of another image" };
    }
    await this.ctx.storage.put(HARNESS_WORKSPACE_KEY, {
      ...seed,
      usedAt: Date.now()
    });
    return { seeded: true };
  }

  #backups(): DirectoryBackup | undefined {
    const backups = this.#cfg.backups;
    if (!backups) return undefined;
    return new DirectoryBackup(this.#container, backups.gateway, {
      binding: backups.binding,
      ...(backups.prefix ? { prefix: backups.prefix } : {})
    });
  }

  /**
   * Every checkout on this disk to R2, replacing its last backup. Only a marked
   * one: an unmarked directory is the image's, and backing it up would replace
   * the checkout's last backup with nothing.
   */
  async #backupAll(): Promise<void> {
    const backups = this.#backups();
    if (!backups) return;
    for (const row of this.#checkouts()) {
      if (!(await this.#marked(row.dir))) continue;
      const record = await backups.backup({
        dir: row.dir,
        exclude: ["**/node_modules"]
      });
      this.ctx.storage.sql.exec(
        "UPDATE sandbox_checkouts SET backup = ? WHERE dir = ?",
        JSON.stringify(record),
        row.dir
      );
      if (row.backup) {
        await backups
          .delete(JSON.parse(row.backup) as DirectoryBackupRecord)
          .catch(() => undefined);
      }
    }
  }

  /**
   * Bring back any recorded checkout a start lost — an image change drops the
   * snapshot, markers with it — and reinstall what came back without its
   * `node_modules`.
   */
  async #restoreMissing(): Promise<void> {
    const backups = this.#backups();
    if (!backups) return;
    for (const row of this.#checkouts()) {
      if (!row.backup || (await this.#marked(row.dir))) continue;
      await backups.restore(JSON.parse(row.backup) as DirectoryBackupRecord);
      await this.#mark(row.dir);
      console.info(`[${this.#cfg.label}] restored a checkout from its backup`, {
        id: this.ctx.id.toString(),
        dir: row.dir
      });
      if (row.kind === "repo") {
        await this.#beginInstall({
          dir: row.dir,
          ...(row.repo ? { repo: row.repo } : {})
        });
      }
    }
  }

  #mark(dir: string): Promise<ExecResult> {
    return this.#rootExec([
      "sh",
      "-c",
      `mkdir -p ${CHECKOUT_MARKS} && printf %s ${shellQuote(dir)} > ${shellQuote(markOf(dir))}`
    ]);
  }

  async #marked(dir: string): Promise<boolean> {
    return (await this.#rootExec(["test", "-f", markOf(dir)])).exitCode === 0;
  }

  /**
   * What `dir`'s last finished install was for, while the `node_modules` it
   * made is the one there: a tree removed and made again — by an install that
   * failed part-way, say — is another directory, and its mark is not its own.
   * Asked as the agent, who can read the mark and not write it:
   * `node_modules` is the agent's, and may be a symlink.
   */
  async #installedAs(dir: string): Promise<string | undefined> {
    const read = await this.#agentExec([
      "sh",
      "-c",
      `stat -c %i ${shellQuote(`${dir}/node_modules`)} && cat ${shellQuote(installMarkOf(dir))}`
    ]);
    if (read.exitCode !== 0) return undefined;
    const [tree = "", mark = ""] = read.stdout.split("\n");
    const space = mark.indexOf(" ");
    return space > 0 && mark.slice(0, space) === tree.trim()
      ? mark.slice(space + 1).trim()
      : undefined;
  }

  /** The `node_modules` an install left in `dir`, by its inode. */
  async #treeOf(dir: string): Promise<string | undefined> {
    const read = await this.#agentExec([
      "stat",
      "-c",
      "%i",
      `${dir}/node_modules`
    ]);
    return read.exitCode === 0 ? read.stdout.trim() : undefined;
  }

  /**
   * Back up and stop the container. Its disk is the next start, as a snapshot.
   *
   * Refused while anything is working — an open run, a command, an install:
   * stopping the harness re-wakes every open session, which starts the
   * container again. Work that arrives meanwhile waits for the stop, then
   * starts a new container.
   */
  async release(): Promise<{ released: boolean; reason?: string }> {
    return this.#exclusive(async () => {
      const busy = await this.busyReason();
      if (busy) return { released: false, reason: busy };
      if (this.#container.running) {
        await this.#backupAll();
        await this.#harness.stop();
      }
      await this.#disarm("sandboxIdle");
      return { released: true };
    });
  }

  /** Mark a use, which moves the idle stop: for work a subclass does that no RPC here sees. */
  protected async touch(): Promise<void> {
    await this.#touch();
  }

  /** Mark a use — after any stop, so a reclaim cannot erase what this call writes. */
  async #touch(): Promise<void> {
    await this.#admit();
    const now = Date.now();
    await this.ctx.storage.put(LAST_USED_KEY, now);
    await this.#arm(
      "sandboxIdle",
      now + (this.#cfg.idleStopMs ?? IDLE_STOP_MS)
    );
  }

  /** Stop a container nobody is using. Anything still working moves the deadline instead. */
  async #onIdle(): Promise<void> {
    const released = await this.release();
    if (!released.released) {
      await this.#arm(
        "sandboxIdle",
        Date.now() + (this.#cfg.idleStopMs ?? IDLE_STOP_MS)
      );
    }
  }

  // --- checkouts and the install -------------------------------------------------

  async noteCheckout(
    record: CheckoutRecord
  ): Promise<{ dir: string; present: boolean }> {
    this.#confine(record.dir);
    this.ctx.storage.sql.exec(
      `INSERT INTO sandbox_checkouts (dir, kind, repo, noted_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(dir) DO UPDATE SET kind = excluded.kind, repo = excluded.repo, noted_at = excluded.noted_at`,
      record.dir,
      record.kind,
      record.repo ?? null,
      Date.now()
    );
    // Noted once it exists, so the mark is what says this disk holds it.
    const present =
      this.#container.running &&
      (await this.#rootExec(["test", "-d", record.dir])).exitCode === 0;
    if (present) await this.#mark(record.dir);
    return { dir: record.dir, present };
  }

  /**
   * The newest recorded checkout, a repository's or a scratchpad's. Starts no
   * container and marks no use, so a sweep asking every sandbox does not keep
   * them alive: a sandbox answers from its record, since a start restores what
   * its disk lost, until a running container is prepared — then only if its
   * `.git` is there.
   */
  async checkoutDir(): Promise<string | undefined> {
    const row = this.ctx.storage.sql
      .exec<{ dir: string }>(
        "SELECT dir FROM sandbox_checkouts ORDER BY noted_at DESC LIMIT 1"
      )
      .toArray()[0];
    if (!row) return undefined;
    // Until this container is prepared, a start may still be restoring what
    // its disk lost: the record is the answer then too.
    if (!this.#container.running) return row.dir;
    const { runtimeId } = await this.#harness.container();
    if (
      !runtimeId ||
      (await this.ctx.storage.get<string>(RUNTIME_READY_KEY)) !== runtimeId
    )
      return row.dir;
    const present = await this.#agentExec(["test", "-d", `${row.dir}/.git`]);
    return present.exitCode === 0 ? row.dir : undefined;
  }

  #checkouts(): {
    dir: string;
    kind: string;
    repo: string | null;
    backup: string | null;
  }[] {
    return this.ctx.storage.sql
      .exec<{
        dir: string;
        kind: string;
        repo: string | null;
        backup: string | null;
      }>("SELECT dir, kind, repo, backup FROM sandbox_checkouts")
      .toArray();
  }

  /**
   * Install a checkout's dependencies, in the background.
   *
   * The command runs detached in the container and writes its exit code to a
   * file, which the alarm reads: a container process outlives the request that
   * started it, and the file outlives the object that is waiting for it.
   */
  async startInstall(target: InstallTarget): Promise<InstallState> {
    this.#confine(target.dir);
    await this.ensureRunning();
    return this.#beginInstall(target);
  }

  /**
   * The install, in a container already prepared. One at a time: package
   * managers in one tree race, and the checkpoint after the last must not
   * catch another still writing. A second checkout waits its turn.
   */
  async #beginInstall(target: InstallTarget): Promise<InstallState> {
    const current = await this.ctx.storage.get<InstallState>(INSTALL_KEY);
    if (current?.state === "running") {
      const armed = await this.ctx.storage.get<ArmedInstall>(INSTALL_ARMED_KEY);
      const queue =
        (await this.ctx.storage.get<InstallTarget[]>(INSTALL_QUEUE_KEY)) ?? [];
      if (
        armed?.dir !== target.dir &&
        !queue.some((queued) => queued.dir === target.dir)
      )
        await this.ctx.storage.put(INSTALL_QUEUE_KEY, [...queue, target]);
      return current;
    }
    const probe = this.#probe();
    const resolution = await resolveInstallCommand(
      probe,
      target.dir,
      this.#cfg.installPlan,
      target.repo
    );
    if (resolution.kind === "skip") {
      const skipped: InstallState = {
        state: "skipped",
        reason: resolution.reason
      };
      await this.ctx.storage.put(INSTALL_KEY, skipped);
      await this.#nextInstall(false);
      return skipped;
    }
    // What this disk already holds needs no install: a fetch that moved no
    // dependency, or a tree a seed brought.
    const files = await installFingerprint(probe, target.dir, resolution);
    // The environment the install runs under shapes what it installs —
    // `NODE_ENV` drops the dev dependencies — so it is part of what a tree is for.
    const fingerprint =
      files === null ? null : `${files}:${await digestEnv(this.#cfg.env)}`;
    if (
      fingerprint !== null &&
      (await this.#installedAs(target.dir)) === fingerprint
    ) {
      const now = Date.now();
      const current: InstallState = {
        state: "done",
        command: resolution.command,
        exitCode: 0,
        finishedAt: now,
        ms: 0
      };
      await this.ctx.storage.put(INSTALL_KEY, current);
      await this.#nextInstall(false);
      return current;
    }
    // Unmarked while it runs, so an install cut short leaves no tree that
    // passes for a finished one.
    await this.#rootExec(["rm", "-f", installMarkOf(target.dir)]);
    const timeoutMs =
      this.#cfg.installPlan.timeoutMs ?? DEFAULT_INSTALL_PLAN.timeoutMs!;
    const job = `${Date.now().toString(36)}`;
    const { exit, log } = installFiles(job);
    // `timeout` ends a hung install; the deadline below settles one whose shell
    // was killed before it could write its exit.
    const script =
      `cd ${shellQuote(target.dir)} && ` +
      `{ timeout --kill-after=10 ${Math.ceil(timeoutMs / 1000)} sh -c ${shellQuote(resolution.command)}; } > ${log} 2>&1; ` +
      `echo $? > ${exit}`;
    // The host's environment and no rule's: an install reaches what it reaches
    // anonymously, as it would anywhere else.
    await this.#container.exec(asAgent(["sh", "-c", script], this.#cfg.env), {
      stdout: "ignore",
      stderr: "ignore"
    });
    const running: InstallState = {
      state: "running",
      command: resolution.command,
      startedAt: Date.now()
    };
    await this.ctx.storage.put(INSTALL_KEY, running);
    await this.ctx.storage.put(INSTALL_ARMED_KEY, {
      ...target,
      job,
      fingerprint,
      limitMs: timeoutMs,
      runtimeId: (await this.#harness.container()).runtimeId ?? ""
    } satisfies ArmedInstall);
    await this.#arm("installPoll", Date.now() + INSTALL_POLL_MS);
    return running;
  }

  /** Start the next queued install, or — the queue empty after a good one — checkpoint. */
  async #nextInstall(succeeded: boolean): Promise<void> {
    // Owed until the queue's end, whatever the installs after this one do: one
    // that finds its tree current installs nothing, and must not drop it.
    if (succeeded) await this.ctx.storage.put(CHECKPOINT_OWED_KEY, true);
    const [next, ...rest] =
      (await this.ctx.storage.get<InstallTarget[]>(INSTALL_QUEUE_KEY)) ?? [];
    if (next) {
      await this.ctx.storage.put(INSTALL_QUEUE_KEY, rest);
      await this.#beginInstall(next);
      return;
    }
    // What a later start begins from, node_modules included.
    if (await this.ctx.storage.get<boolean>(CHECKPOINT_OWED_KEY)) {
      await this.checkpoint();
      await this.ctx.storage.delete(CHECKPOINT_OWED_KEY);
    }
  }

  async #onInstallPoll(): Promise<void> {
    const state = await this.ctx.storage.get<InstallState>(INSTALL_KEY);
    if (state?.state !== "running") return;
    const armed = await this.ctx.storage.get<ArmedInstall>(INSTALL_ARMED_KEY);
    const fail = async (error: string, tail?: string) => {
      await this.ctx.storage.put(INSTALL_KEY, {
        state: "failed",
        command: state.command,
        error,
        finishedAt: Date.now(),
        ...(tail ? { tail } : {})
      } satisfies InstallState);
      // The container is gone, and the queue with it: a new one restores and
      // installs again from its own start.
      if (!this.#container.running) {
        await this.ctx.storage.delete(INSTALL_QUEUE_KEY);
        return;
      }
      await this.#nextInstall(false);
    };
    if (!this.#container.running || !armed) {
      await fail("the container stopped while it installed");
      return;
    }
    // Another container is not running it: the disk it was writing is gone
    // with the one that was, so it runs again here.
    if ((await this.#harness.container()).runtimeId !== armed.runtimeId) {
      await this.ctx.storage.put(INSTALL_KEY, {
        state: "failed",
        command: state.command,
        error: "the container it ran in was replaced",
        finishedAt: Date.now()
      } satisfies InstallState);
      await this.#beginInstall({
        dir: armed.dir,
        ...(armed.repo ? { repo: armed.repo } : {})
      });
      return;
    }
    const { exit: exitFile, log } = installFiles(armed.job);
    // As the agent: the files are in its directory, and a root read would
    // follow a symlink it left there into a file only root may read.
    const done = await this.#agentExec([
      "sh",
      "-c",
      `cat ${exitFile} 2>/dev/null; echo; tail -c 2000 ${log} 2>/dev/null`
    ]);
    const [exit = "", ...tail] = done.stdout.split("\n");
    if (exit.trim() === "") {
      if (Date.now() > state.startedAt + armed.limitMs + INSTALL_GRACE_MS) {
        await fail(
          "the install was killed before it could report how it ended",
          tail.join("\n").trim()
        );
        return;
      }
      await this.#arm("installPoll", Date.now() + INSTALL_POLL_MS);
      return;
    }
    const exitCode = Number(exit.trim());
    const finishedAt = Date.now();
    if (exitCode !== 0) {
      await fail(
        exitCode === 124
          ? `ran past its limit of ${humanMs(armed.limitMs)}`
          : `exited ${exitCode}`,
        tail.join("\n").trim()
      );
      return;
    }
    const tree = armed.fingerprint ? await this.#treeOf(armed.dir) : undefined;
    if (armed.fingerprint && tree) {
      await this.#rootExec([
        "sh",
        "-c",
        `mkdir -p ${INSTALL_MARKS} && printf '%s %s' ${shellQuote(tree)} ${shellQuote(armed.fingerprint)} > ${shellQuote(installMarkOf(armed.dir))}`
      ]);
    }
    await this.ctx.storage.put(INSTALL_KEY, {
      state: "done",
      command: state.command,
      exitCode,
      finishedAt,
      ms: finishedAt - state.startedAt
    } satisfies InstallState);
    await this.#nextInstall(true);
  }

  async advisories(): Promise<readonly SandboxAdvisory[]> {
    const install = (await this.ctx.storage.get<InstallState>(INSTALL_KEY)) ?? {
      state: "idle"
    };
    const armed = await this.ctx.storage.get<{ dir: string }>(
      INSTALL_ARMED_KEY
    );
    const treePresent =
      armed !== undefined &&
      this.#container.running &&
      (await this.#rootExec(["test", "-d", `${armed.dir}/node_modules`]))
        .exitCode === 0;
    return deriveAdvisories({ install, dependencyTreePresent: treePresent });
  }

  #probe(): InstallProbe {
    return {
      exists: async (path) =>
        (await this.#rootExec(["test", "-e", path])).exitCode === 0,
      // As the agent: a checkout's files are its own, and may be symlinks.
      readFile: async (path) => {
        const read = await this.#agentExec(["cat", path]);
        if (read.exitCode !== 0)
          throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
        return read.stdout;
      }
    };
  }

  // --- reclaim and debug ---------------------------------------------------------

  /** Empty a sandbox nobody has used in `maxIdleMs`: its container and backups, and what {@link reclaimStorage} says. */
  async reclaimIfIdle(
    maxIdleMs: number
  ): Promise<{ reclaimed: boolean; idleMs: number }> {
    return this.#exclusive(() => this.#reclaim(maxIdleMs));
  }

  async #reclaim(
    maxIdleMs: number
  ): Promise<{ reclaimed: boolean; idleMs: number }> {
    const lastUsed = (await this.ctx.storage.get<number>(LAST_USED_KEY)) ?? 0;
    const idleMs = Date.now() - lastUsed;
    if (lastUsed === 0 || idleMs < maxIdleMs)
      return { reclaimed: false, idleMs };
    // Last use is when work began, so what is still working is asked directly.
    if (await this.busyReason()) return { reclaimed: false, idleMs };
    if (this.#container.running) await this.#container.destroy("reclaimed");
    const backups = this.#backups();
    for (const row of this.#checkouts()) {
      if (backups && row.backup) {
        await backups
          .delete(JSON.parse(row.backup) as DirectoryBackupRecord)
          .catch(() => undefined);
      }
    }
    // What a start restores from goes with the container and the backups,
    // whatever a subclass keeps: a start would otherwise restore a disk the
    // reclaim emptied, or fail on a backup it deleted.
    this.ctx.storage.sql.exec("DELETE FROM sandbox_checkouts");
    await this.ctx.storage.delete([
      HARNESS_WORKSPACE_KEY,
      CHECKPOINT_KEY,
      INSTALL_KEY
    ]);
    await this.reclaimStorage();
    return { reclaimed: true, idleMs };
  }

  /**
   * What a reclaim leaves once the container and the backups are gone: by
   * default nothing, and this instance ends, since it still holds the state it
   * deleted. A subclass whose storage outlives its container overrides it.
   */
  protected async reclaimStorage(): Promise<void> {
    this.#gone = true;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // After the reply: this instance still holds the state just deleted.
    setTimeout(() => this.ctx.abort("sandbox reclaimed"), 0);
  }

  /** For acceptance runs only, behind a secret: reset this object, destroy its container, or run as root. */
  async debug(
    secret: string,
    op:
      | { kind: "reset" }
      | { kind: "destroy" }
      | { kind: "root-exec"; argv: string[] }
  ): Promise<ExecResult | { ok: true }> {
    const binding = this.#cfg.debugSecretBinding;
    const expected = binding
      ? (this.env as Record<string, unknown>)[binding]
      : undefined;
    if (
      typeof expected !== "string" ||
      expected === "" ||
      secret !== expected
    ) {
      throw new Error("debug is not enabled for this sandbox");
    }
    switch (op.kind) {
      case "reset":
        setTimeout(() => this.ctx.abort("debug reset"), 0);
        return { ok: true };
      case "destroy":
        await this.#container.destroy("debug destroy");
        return { ok: true };
      case "root-exec":
        return this.#rootExec(op.argv);
    }
  }
}

interface InstallTarget {
  dir: string;
  repo?: string;
}

/** The running install: its checkout, the job its files are named for, its limit, and the container it runs in. */
interface ArmedInstall extends InstallTarget {
  job: string;
  /** What the install is for: written to {@link INSTALL_MARKS} once it succeeds. */
  fingerprint: string | null;
  limitMs: number;
  runtimeId: string;
}

function installFiles(job: string): { exit: string; log: string } {
  return {
    exit: `${RUN_DIR}/install-${job}.exit`,
    log: `${RUN_DIR}/install-${job}.log`
  };
}

function markOf(dir: string): string {
  return `${CHECKOUT_MARKS}/${encodeURIComponent(dir)}`;
}

function installMarkOf(dir: string): string {
  return `${INSTALL_MARKS}/${encodeURIComponent(dir)}`;
}

/**
 * `env`, in key order, as a digest a fingerprint can carry.
 *
 * The width is load-bearing: this goes into an install mark stored on the
 * container's disk, so changing it makes every tree already marked look
 * uninstalled and costs each one an install it does not need.
 */
async function digestEnv(
  env: Readonly<Record<string, string>> | undefined
): Promise<string> {
  const sorted = Object.entries(env ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  return (await sha256Hex(JSON.stringify(sorted))).slice(0, 16);
}

function isNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}
