import { WorkerEntrypoint } from "cloudflare:workers";
import { Agent } from "agents";
import { echoAdapter } from "agents/harness/container/daemon";
import type { EgressRoute } from "agents/harness/container";
import type {
  Definition,
  HarnessEvent,
  HarnessSnapshot,
  MemoryFile,
  MemoryWrite,
  MemoryWriteResult
} from "@dynamicagents/agents-core";
import {
  DEFAULT_INSTALL_PLAN,
  HarnessSessionObject,
  SandboxObjectBase,
  SESSION_HOST,
  SESSION_PATHS,
  sandboxEgress,
  sessionEgress,
  type ExecResult,
  type HarnessSessionConfig,
  type SandboxEgressRule,
  type SandboxObjectConfig,
  type SandboxUser,
  type SessionToolServer
} from "../src/sandbox/index.js";
// Its own module, not the barrel: that brings core and Think into this Worker.
import { githubSandboxEgress } from "../src/repo-github/sandbox-egress.js";
import { withControlSession } from "../src/sandbox/daemon/composite.js";
import {
  sessionAdapter,
  type SessionDriver,
  type SessionSpawn
} from "../src/sandbox/daemon/session-adapter.js";
import { CLAUDE_CODE_PROMPT_CACHE_MS } from "../src/claude-code/cache.js";
import { claudeCodeDriver } from "../src/claude-code/daemon/index.js";
import { CODEX_PROMPT_CACHE_MS } from "../src/codex/cache.js";
import { codexDriver } from "../src/codex/daemon/index.js";
import { containerFor, fakeOf } from "./sandbox/fake-container.js";
import { TEST_DEFINITION } from "./sandbox/definition.js";
import { fakeClaudeSpawn } from "./sandbox/fake-claude.js";
import { fakeCodexSpawn } from "./sandbox/fake-codex.js";
import {
  emptyRecord,
  Holds,
  MemoryFs,
  type CliRecord
} from "./sandbox/fake-cli.js";

/**
 * The Worker under test.
 *
 * `@dynamicagents/agents-plugins` is a library, not a Worker, and this file carries no
 * plugin *composition*: that belongs to an app built on the package. The
 * sandboxes are here because `/sandbox` ships a Durable Object base class, so
 * the only way to exercise it is to bind a subclass, over a fake container.
 */

/** Released by {@link TestSandboxDO.freeExec}. */
let held: (() => void) | undefined;

/**
 * A sandbox over a fake container: the real harness, the real daemon core with
 * the echo adapter behind the control session, and `exec` answered by a script
 * a spec sets. What only a real container can show is in the harness spike.
 */
export class TestSandboxDO extends SandboxObjectBase {
  protected override containerFor(ctx: DurableObjectState): Container {
    return containerFor(ctx.id, withControlSession(echoAdapter)).asContainer();
  }

  protected sandboxConfig(): SandboxObjectConfig {
    return {
      label: "test-sandbox",
      adapter: echoAdapter.id,
      instance: "lite",
      env: { HOST_ENV: "host" },
      egress: {
        // This package declares no ambient `Env`, so `ctx.exports` is untyped here.
        entrypoint: (
          this.ctx.exports as unknown as {
            TestSandboxEgress: SandboxObjectConfig["egress"]["entrypoint"];
          }
        ).TestSandboxEgress,
        self: this.self(),
        rules: this.rules()
      },
      installPlan: { ...DEFAULT_INSTALL_PLAN, overrides: {} }
    };
  }

  protected self(): string {
    return "TEST_SANDBOX";
  }

  protected rules(): SandboxEgressRule[] {
    return [];
  }

  /** {@link SandboxObjectBase.execAs}, which is a subclass's, reached for a spec. */
  runAs(
    user: SandboxUser,
    argv: readonly string[],
    options: { env?: Record<string, string> } = {}
  ): Promise<ExecResult> {
    return this.execAs(user, argv, options);
  }

  /** The name this sandbox was reached by, for a rule's handler that calls back into it. */
  whoami(): string | null {
    return this.ctx.id.name ?? null;
  }

  /** A request from the container to `url`, through the intercept registered for its host. */
  async throughEgress(url: string): Promise<string> {
    const fake = fakeOf(this.ctx.id);
    const host = new URL(url).hostname;
    const binding = fake.intercepts.get(host) ?? fake.httpsIntercepts.get(host);
    if (!binding) throw new Error(`nothing intercepts ${host}`);
    return (await binding.fetch(url)).text();
  }

  /** What the fake saw, for a spec to assert on. */
  fake() {
    const fake = fakeOf(this.ctx.id);
    return {
      running: fake.running,
      starts: fake.starts,
      lastStart: fake.lastStart,
      snapshots: fake.snapshots,
      execs: fake.execs.map((call) => call.cmd),
      execEnvs: fake.execs.map((call) => call.env ?? null),
      execCwds: fake.execs.map((call) => call.cwd ?? null),
      httpHosts: [...fake.intercepts.keys()],
      httpsHosts: [...fake.httpsIntercepts.keys()],
      startEnv: { ...fake.lastEnv },
      inactivityTimeoutMs: fake.inactivityTimeoutMs
    };
  }

  /** Answer `exec` calls whose joined command includes `match` with `stdout`. */
  answer(match: string, stdout: string, exitCode = 0): void {
    const previous = fakeOf(this.ctx.id).script;
    fakeOf(this.ctx.id).script = (call) =>
      call.cmd.join(" ").includes(match)
        ? { stdout, exitCode }
        : previous(call);
  }

  /** Hold `exec` calls whose joined command includes `match` until {@link freeExec}. */
  holdExec(match: string): void {
    const fake = fakeOf(this.ctx.id);
    const previous = fake.script;
    const until = new Promise<void>((resolve) => (held = resolve));
    fake.script = (call) =>
      call.cmd.join(" ").includes(match) ? { until } : previous(call);
  }

  freeExec(): void {
    held?.();
  }

  crash(): Promise<void> {
    return fakeOf(this.ctx.id).crash();
  }

  stored(key: string): Promise<unknown> {
    return this.ctx.storage.get(key);
  }
}

/**
 * A rule as a plugin declares one: a host over HTTPS, a placeholder for its
 * processes, and a handler that answers with where the request was aimed and
 * which sandbox it came from — reached back through `call.sandbox()`.
 */
const PROBE_RULE: SandboxEgressRule = {
  name: "probe",
  https: { "api.example.com": "https://api.example.com/v1" },
  env: { PROBE_TOKEN: "placeholder" },
  async handle(call) {
    const sandbox = call.sandbox() as unknown as {
      whoami(): Promise<string | null>;
    };
    return Response.json({
      target: call.target.toString(),
      sandbox: await sandbox.whoami()
    });
  }
};

/** GitHub's rule, as a sandbox running `sandboxRepoGit` carries it. */
const GITHUB_RULE = githubSandboxEgress({
  tokenBinding: "GITHUB_TOKEN",
  push: { repos: ["dynamicagents/plugins"], branches: ["coding/*"] }
});

/**
 * Core's tool server as a session's egress hands it the scope: answers with
 * the scope it was given, the session object's own context read through it,
 * or with a file read through it (`?read=<path>`, at most 64 bytes).
 */
const TEST_TOOLS: SessionToolServer = {
  async fetch(request, _env, scope) {
    const read = new URL(request.url).searchParams.get("read");
    if (read !== null) {
      const file = await scope.readFile!(read, 64);
      return Response.json(
        file.ok
          ? { ok: true, text: new TextDecoder().decode(file.bytes) }
          : file
      );
    }
    const sessionObject = scope.sessionObject as
      { toolScope(): Promise<{ contextId: string } | null> } | undefined;
    return Response.json({
      agent: scope.agent,
      contextId: scope.contextId,
      files: scope.readFile !== undefined,
      sessionObject: (await sessionObject?.toolScope())?.contextId ?? null
    });
  }
};

/** A session's own host, as a session sandbox carries it. */
const SESSION_RULE = sessionEgress({ toolServer: TEST_TOOLS });

/** The rules the test entrypoint serves: every rule a test sandbox may carry. */
const TEST_RULES: readonly SandboxEgressRule[] = [
  PROBE_RULE,
  GITHUB_RULE,
  SESSION_RULE
];

/** The same, carrying {@link PROBE_RULE}. */
export class TestSandboxHttpsDO extends TestSandboxDO {
  protected override self(): string {
    return "TEST_SANDBOX_HTTPS";
  }

  protected override rules(): SandboxEgressRule[] {
    return [PROBE_RULE];
  }
}

/** The same, carrying {@link GITHUB_RULE}. */
export class TestSandboxGitDO extends TestSandboxDO {
  protected override self(): string {
    return "TEST_SANDBOX_GIT";
  }

  protected override rules(): SandboxEgressRule[] {
    return [GITHUB_RULE];
  }
}

interface IdentityState {
  version: string;
  definition: Definition;
  memory: MemoryFile[] | null;
}

/**
 * The identity a session works for, as core's `HarnessIdentity` and its event
 * sink: a Definition and memory a spec sets, and a record of every push and
 * commit. An `Agent`, because a session reaches its `reportTo` by
 * `getAgentByName`.
 */
export class TestIdentity extends Agent<Cloudflare.Env> {
  #failPushes = 0;
  #failCommits = 0;

  #state(): IdentityState {
    return (
      this.ctx.storage.kv.get<IdentityState>("identity") ?? {
        version: "v1",
        definition: TEST_DEFINITION,
        memory: []
      }
    );
  }

  configure(state: Partial<IdentityState>): void {
    this.ctx.storage.kv.put("identity", { ...this.#state(), ...state });
  }

  async harnessSnapshot(known?: string): Promise<HarnessSnapshot> {
    const state = this.#state();
    this.#log("snapshots", known ?? null);
    return {
      version: state.version,
      ...(known === state.version ? {} : { definition: state.definition }),
      memory: state.memory
    };
  }

  async memoryCommit(
    session: string,
    writes: MemoryWrite[]
  ): Promise<MemoryWriteResult[]> {
    if (this.#failCommits > 0) {
      this.#failCommits -= 1;
      throw new Error("the identity is down");
    }
    this.#log("commits", { session, writes });
    const state = this.#state();
    if (state.memory === null)
      return writes.map((w) => ({
        path: w.path,
        applied: false,
        reason: "memory is off"
      }));
    const memory = new Map(state.memory.map((file) => [file.path, file]));
    const results = writes.map((write): MemoryWriteResult => {
      const held = memory.get(write.path);
      if (
        write.basedOn !== undefined &&
        write.basedOn !== (held?.writtenAt ?? null)
      )
        return { path: write.path, applied: false, reason: "stale" };
      if (write.content === null) memory.delete(write.path);
      else
        memory.set(write.path, {
          path: write.path,
          content: write.content,
          writtenAt: write.writtenAt,
          writtenBy: session
        });
      return { path: write.path, applied: true, writtenAt: write.writtenAt };
    });
    this.configure({ memory: [...memory.values()] });
    return results;
  }

  async harnessEvents(session: string, events: HarnessEvent[]): Promise<void> {
    if (this.#failPushes > 0) {
      this.#failPushes -= 1;
      throw new Error("the identity is down");
    }
    this.#log("pushes", { session, events });
  }

  /** Refuse the next `n` pushes. */
  failPushes(n: number): void {
    this.#failPushes = n;
  }

  /** Refuse the next `n` memory commits. */
  failCommits(n: number): void {
    this.#failCommits = n;
  }

  /** What was logged under `key`, oldest first. */
  logged(key: "snapshots" | "commits" | "pushes"): unknown[] {
    return this.ctx.storage.kv.get<unknown[]>(`log:${key}`) ?? [];
  }

  memory(): MemoryFile[] | null {
    return this.#state().memory;
  }

  #log(key: string, entry: unknown): void {
    this.ctx.storage.kv.put(`log:${key}`, [
      ...(this.ctx.storage.kv.get<unknown[]>(`log:${key}`) ?? []),
      entry
    ]);
  }
}

/**
 * Each session sandbox's CLI across its containers, the holds its specs
 * release, and every entry its adapter persisted, in order.
 */
const clis = new Map<
  string,
  {
    record: CliRecord;
    holds: Holds;
    fs: MemoryFs | undefined;
    kept: unknown[];
    /** Written to the disk as the next prelude is fetched, or `null` to delete. */
    duringPrelude: Record<string, string | null>;
  }
>();

function cliOf(id: DurableObjectId) {
  let cli = clis.get(id.toString());
  if (!cli) {
    cli = {
      record: emptyRecord(),
      holds: new Holds(),
      fs: undefined,
      kept: [],
      duringPrelude: {}
    };
    clis.set(id.toString(), cli);
  }
  return cli;
}

/** Where every session's home is made. */
export const TEST_HOMES = "/sessions";

/**
 * A session sandbox over a fake container whose daemon serves the real session
 * adapter and a CLI's real driver, talking to that CLI's fake. Every container
 * start is a new disk, so a restart has only what the sandbox kept.
 */
abstract class TestSessionBase extends HarnessSessionObject {
  protected abstract driver(): SessionDriver;
  protected abstract fakeSpawn(
    fs: MemoryFs,
    record: CliRecord,
    holds: Holds
  ): SessionSpawn;
  /** Its binding in `wrangler.jsonc`. */
  protected abstract binding(): string;

  protected override containerFor(ctx: DurableObjectState): Container {
    const cli = cliOf(ctx.id);
    return containerFor(ctx.id, () => {
      const fs = new MemoryFs();
      cli.fs = fs;
      const adapter = sessionAdapter({
        driver: this.driver(),
        spawn: this.fakeSpawn(fs, cli.record, cli.holds),
        fs,
        fetch: async (input, init) => {
          const binding = fakeOf(ctx.id).intercepts.get(SESSION_HOST);
          if (!binding) throw new Error(`nothing intercepts ${SESSION_HOST}`);
          if (new URL(String(input)).pathname === SESSION_PATHS.prelude) {
            const writes = Object.entries(cli.duringPrelude);
            cli.duringPrelude = {};
            for (const [path, text] of writes)
              await (text === null ? fs.rm(path) : fs.write(path, text));
          }
          return binding.fetch(input, init);
        },
        homes: TEST_HOMES,
        abortGraceMs: 2_000
      });
      return withControlSession({
        ...adapter,
        open: (context) =>
          adapter.open({
            ...context,
            persist: (entries) => {
              cli.kept.push(...structuredClone(entries));
              context.persist(entries);
            }
          })
      });
    }).asContainer();
  }

  protected sandboxConfig(): SandboxObjectConfig {
    return {
      label: "test-session",
      adapter: this.driver().id,
      instance: "lite",
      egress: {
        entrypoint: (
          this.ctx.exports as unknown as {
            TestSandboxEgress: SandboxObjectConfig["egress"]["entrypoint"];
          }
        ).TestSandboxEgress,
        self: this.binding(),
        rules: [SESSION_RULE]
      },
      installPlan: { ...DEFAULT_INSTALL_PLAN, overrides: {} }
    };
  }

  protected override sessionConfig(): HarnessSessionConfig {
    return { compactInstructions: "keep the plan" };
  }

  /** What the CLI was asked and did, across this sandbox's containers. */
  cli(): CliRecord {
    return structuredClone(cliOf(this.ctx.id).record);
  }

  /**
   * Write (or with `null` delete) files on the disk as the next prelude is
   * fetched: a CLI's background work landing between a run's first memory
   * commit and the render.
   */
  writeDuringPrelude(files: Record<string, string | null>): void {
    cliOf(this.ctx.id).duringPrelude = files;
  }

  /** Whether the CLI is held on `name` now. */
  holding(name: string): boolean {
    return cliOf(this.ctx.id).holds.holding(name);
  }

  /** Let what the CLI holds on `name` go on. */
  free(name: string): void {
    cliOf(this.ctx.id).holds.release(name);
  }

  /** Every entry the adapter persisted, across containers, in order. */
  kept(): unknown[] {
    return structuredClone(cliOf(this.ctx.id).kept);
  }

  /** {@link MemoryFs.growNextRead}, on the current container's disk. */
  growNextRead(match: string, text: string): void {
    cliOf(this.ctx.id).fs?.growNextRead(match, text);
  }

  /** A file on the current container's disk, as text. */
  diskFile(path: string): string | null {
    return cliOf(this.ctx.id).fs?.text(path) ?? null;
  }

  /** When a file on the current container's disk was last written, or `null`. */
  async diskTime(path: string): Promise<number | null> {
    return (await cliOf(this.ctx.id).fs?.stat(path))?.mtimeMs ?? null;
  }

  /** Write a file on the current container's disk, as a CLI's own work between runs does. */
  async diskWrite(path: string, text: string): Promise<void> {
    await cliOf(this.ctx.id).fs?.write(path, text);
  }

  /** Every file on the current container's disk under `dir`. */
  diskFiles(dir: string): string[] {
    return cliOf(this.ctx.id).fs?.under(dir).sort() ?? [];
  }

  crash(): Promise<void> {
    return fakeOf(this.ctx.id).crash();
  }

  fake() {
    const fake = fakeOf(this.ctx.id);
    return { running: fake.running, starts: fake.starts };
  }

  /** A request from the container to `url`, through the intercept registered for its host. */
  async throughEgress(url: string, init?: RequestInit): Promise<string> {
    const binding = fakeOf(this.ctx.id).intercepts.get(new URL(url).hostname);
    if (!binding)
      throw new Error(`nothing intercepts ${new URL(url).hostname}`);
    const response = await binding.fetch(url, init);
    return `${response.status} ${await response.text()}`;
  }

  stored(key: string): unknown {
    return this.ctx.storage.kv.get(key);
  }
}

/** Claude Code's session, over `./sandbox/fake-claude.ts`. */
export class TestSessionDO extends TestSessionBase {
  protected readonly promptCacheMs = CLAUDE_CODE_PROMPT_CACHE_MS;

  protected driver(): SessionDriver {
    return claudeCodeDriver();
  }

  protected fakeSpawn(fs: MemoryFs, record: CliRecord, holds: Holds) {
    return fakeClaudeSpawn(fs, record, holds);
  }

  protected binding(): string {
    return "TEST_SESSION";
  }
}

/** Codex's session, over `./sandbox/fake-codex.ts`. */
export class TestCodexSessionDO extends TestSessionBase {
  protected readonly promptCacheMs = CODEX_PROMPT_CACHE_MS;

  protected driver(): SessionDriver {
    return codexDriver();
  }

  protected fakeSpawn(fs: MemoryFs, record: CliRecord, holds: Holds) {
    return fakeCodexSpawn(fs, record, holds);
  }

  protected binding(): string {
    return "TEST_CODEX_SESSION";
  }
}

/** The entrypoint a sandbox's routes are handed to. */
export class TestSandboxEgress extends WorkerEntrypoint<
  Cloudflare.Env,
  { routes: readonly EgressRoute[] }
> {
  override fetch(request: Request): Promise<Response> {
    return sandboxEgress(
      request,
      this.ctx.props.routes,
      this.env as Record<string, unknown>,
      TEST_RULES
    );
  }
}

export default {
  fetch: () => new Response("da-plugins test host", { status: 200 })
} satisfies ExportedHandler<Cloudflare.Env>;
