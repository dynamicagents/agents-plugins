/**
 * `@dynamicagents/agents-plugins/codex/daemon`: Codex as a session sandbox's
 * CLI: the driver `serveSandboxDaemon` runs one long-lived `codex app-server`
 * with, spoken to in JSON-RPC over its stdio. Node-only, like the daemon it
 * plugs into.
 *
 * What each behaviour rests on is a spike or the probe
 * (`scripts/probe-codex.mjs`), and the probe re-checks every one at a new
 * version: a `turn/start` sent while a turn runs is folded into it; the soul of
 * a resumed thread changes only when a new process resumes it and then
 * compacts; a compaction sent while a turn runs ends that turn; an interrupt
 * of the root turn does not reach a helper agent's.
 */
import type { HarnessAsk, HarnessQuestion } from "@dynamicagents/agents-core";
import type {
  ConnectionStart,
  DriverConnection,
  DriverSignal,
  SessionDriver,
  SessionFs,
  SessionProcess
} from "../../sandbox/daemon/session-adapter.js";
import type { RunPrelude } from "../../sandbox/session/wire.js";
import {
  COMPACT_INPUT,
  SESSION_HOST,
  SESSION_PATHS
} from "../../sandbox/constants.js";
import {
  itemCompletedCard,
  itemStartedCard,
  planCard,
  type Card,
  type Item
} from "../cards.js";
import { OPENAI_PLACEHOLDER_HOST } from "../placeholder.js";
import { VERIFIED_CODEX_VERSION } from "../verified.js";

export interface CodexDriverOptions {
  /** Reported in the daemon's `hello`, and what the sandbox's config names as its adapter. */
  id?: string;
  /**
   * A model the {@link provider} serves. Unset, Codex asks for its own
   * default, which can be newer than what the API serves: on the default
   * provider, through AI Gateway, Unified Billing refuses such a model
   * (error 2049).
   */
  model?: string;
  /** `model_reasoning_effort`: one of the levels the model lists. Unset, the model's default. */
  effort?: string;
  /** Who the session's own commits are attributed to: every git it starts. */
  author?: { name: string; email: string };
  /** More environment for the session. Never a credential: it is the container's. */
  env?: Readonly<Record<string, string>>;
  /**
   * Where Codex's model is, and what it signs in with: what the sandbox's
   * egress rule for {@link OPENAI_PLACEHOLDER_HOST} expects. Default
   * {@link API_PROVIDER}, which `codexEgress` serves.
   */
  provider?: CodexProvider;
}

/**
 * A model provider for Codex, rendered into its home before every run. Codex
 * reads its provider from `config.toml`, and a sign-in from a file beside it,
 * so a provider is lines and files rather than environment.
 */
export interface CodexProvider {
  /** Its key under `[model_providers]`, which `model_provider` names. */
  id: string;
  /**
   * The lines of its `[model_providers.<id>]` table. A `name` of `OpenAI`
   * makes Codex compact on OpenAI's servers, which ignores `compact_prompt`.
   */
  table: readonly string[];
  /** Top-level `config.toml` lines it needs beside the table. */
  settings?: readonly string[];
  /**
   * Files written under `CODEX_HOME` before each run, by their path there,
   * such as a placeholder `auth.json`. Never a credential: the container can
   * read them.
   */
  files?(now: number): Readonly<Record<string, string>>;
}

/**
 * The Responses API at {@link OPENAI_PLACEHOLDER_HOST}, with no key: the
 * gateway `codexEgress` forwards to pays. Codex asks a provider like this one
 * for nothing but `responses`.
 */
export const API_PROVIDER: CodexProvider = {
  id: "harness",
  table: [
    `name = "AI Gateway"`,
    `base_url = "http://${OPENAI_PLACEHOLDER_HOST}/v1"`,
    `wire_api = "responses"`
  ]
};

/** Codex's home, under the session's: what `CODEX_HOME` names. */
const CODEX_DIR = ".codex";
/** The session's own files, under its home: none of them mirrored. */
const HARNESS_DIR = ".harness";
/** Which skill folders the last render wrote, so a skill the Definition dropped goes too. */
const SKILLS_WRITTEN = `${HARNESS_DIR}/codex-skills.json`;
/** Codex's memory, which it reads and consolidates itself. */
const MEMORY_DIR = `${CODEX_DIR}/memories_v2`;

/**
 * The memory the identity keeps: what consolidation writes, skills included,
 * and the notes the model writes for it. The rest of the folder is Codex's
 * machinery, its git baseline and its scratch, which stays with the session.
 */
const MEMORY_FILES =
  /^(memory_summary\.md|MEMORY\.md|raw_memories\.md|(rollout_summaries|skills)\/.+|extensions\/[^/]+\/notes\/.+)$/;

/**
 * Codex's own compaction prompt, copied under Apache-2.0 from
 * https://github.com/openai/codex/blob/main/codex-rs/prompts/templates/compact/prompt.md
 * with the attribution in `NOTICE`. `compact_prompt` replaces it rather than
 * adding to it, so a session with compaction instructions sends this and then
 * them. The probe checks it is still what Codex sends with none.
 */
export const CODEX_COMPACT_PROMPT =
  "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n\nInclude:\n- Current progress and key decisions made\n- Important context, constraints, or user preferences\n- What remains to be done (clear next steps)\n- Any critical data, examples, or references needed to continue\n\nBe concise, structured, and focused on helping the next LLM seamlessly continue the work.";

/** A name Codex takes as a bare TOML key: an MCP server's, also in its tool names, and a provider's. */
const SERVER_NAME = /^[A-Za-z0-9_-]+$/;

/**
 * Notifications nobody reads here. Text and cards come from `item/completed`,
 * because a steer can discard a message mid-stream that its deltas already
 * showed.
 */
const OPTED_OUT = [
  "item/agentMessage/delta",
  "item/plan/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/reasoning/textDelta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "command/exec/outputDelta",
  "thread/sample/textDelta"
];

/**
 * The root's agent calls that give an agent work, a turn included. The rest
 * (`wait`, `listAgents`, `closeAgent`, `interruptAgent`) only ask after one,
 * and `sendMessage` starts no turn.
 */
const WORK_CALLS = new Set([
  "spawnAgent",
  "followupTask",
  "sendInput",
  "resumeAgent"
]);

/** Codex, as a session sandbox runs it. */
export function codexDriver(options: CodexDriverOptions = {}): SessionDriver {
  // Moved, the conversations land outside `.codex/sessions`, which is all the
  // sandbox mirrors, and a lost container could not resume one.
  if (options.env && "CODEX_HOME" in options.env) {
    throw new Error(
      "codex: CODEX_HOME cannot be set through `env`: each session keeps its " +
        "conversations under its own home's .codex/sessions, which is what the " +
        "sandbox keeps for a lost container to resume from"
    );
  }
  const provider = options.provider ?? API_PROVIDER;
  if (!SERVER_NAME.test(provider.id))
    throw new Error(
      `codex: the provider's id "${provider.id}" is a TOML table key: letters, digits, "-" and "_"`
    );
  return {
    id: options.id ?? "codex",
    version: VERIFIED_CODEX_VERSION,
    label: "Codex",
    // `sessions/` alone resumes a thread; the SQLite files beside it are an
    // index Codex rebuilds. The memory folder's git is Codex's baseline: kept,
    // a new container consolidates only when the memory changed.
    stateDirs: [`${CODEX_DIR}/sessions`, `${MEMORY_DIR}/.git`],
    memoryDir: (home) => `${home}/${MEMORY_DIR}`,
    memoryFiles: (path) => MEMORY_FILES.test(path),
    render: (prelude, home, fs) => render(options, prelude, home, fs),
    command: ({ home }) => ({
      argv: ["codex", "app-server"],
      env: sessionEnv(options, home)
    }),
    connect: (process, start) => new CodexConnection(process, start)
  };
}

/**
 * The session's environment. Git's identity is an environment, as in
 * `/claude-code`, applied after `env` so `GIT_AUTHOR_*` and `GIT_COMMITTER_*` are one answer, and
 * `CODEX_HOME` last, since the sandbox keeps only what is under it.
 */
function sessionEnv(
  options: CodexDriverOptions,
  home: string
): Record<string, string> {
  const author = options.author;
  return {
    ...options.env,
    ...(author
      ? {
          GIT_AUTHOR_NAME: author.name,
          GIT_AUTHOR_EMAIL: author.email,
          GIT_COMMITTER_NAME: author.name,
          GIT_COMMITTER_EMAIL: author.email
        }
      : {}),
    CODEX_HOME: `${home}/${CODEX_DIR}`
  };
}

/** The Definition's servers Codex can be given, and why each other one is not. */
function servers(prelude: RunPrelude): {
  offered: { name: string; url: string }[];
  skipped: string[];
} {
  const offered: { name: string; url: string }[] = [];
  const skipped: string[] = [];
  for (const server of prelude.definition.mcpServers) {
    if (server.name === "harness") {
      skipped.push(
        `the Definition's server "harness" is not offered: that name is the session's own`
      );
    } else if (server.transport === "sse") {
      skipped.push(
        `the Definition's server "${server.name}" is not offered: it speaks SSE, and Codex has no SSE client`
      );
    } else if (!SERVER_NAME.test(server.name)) {
      skipped.push(
        `the Definition's server "${server.name}" is not offered: Codex takes a name of letters, digits, "-" and "_"`
      );
    } else offered.push({ name: server.name, url: server.url });
  }
  return { offered, skipped };
}

/**
 * The Definition, in Codex's home: `config.toml`, owned whole by this driver
 * and written every run; the provider's files; and the skills.
 *
 * - `approval_policy = "never"` and `danger-full-access`: every command runs,
 *   bounded by the container and its egress, which is what `/claude-code`'s
 *   `bypassPermissions` is. A policy that asks would hold the run on a reply
 *   from the daemon, where no person is.
 * - Codex's own tools keep its defaults: its question tool, which returns at
 *   once and is the run's ask as `ask_user` is; the tool that messages the
 *   person mid-turn, whose message is said; sub-agents, sleep and goals.
 * - `harness` is core's tools at the session host. MCP tools are deferred, and
 *   the server's instructions are what names them to the model.
 * - No plugins: Codex would sync a marketplace OpenAI curates, from ChatGPT's
 *   backend and GitHub, and offer what it installs. What the model is offered
 *   beyond Codex's own tools is the Definition's.
 */
async function render(
  options: CodexDriverOptions,
  prelude: RunPrelude,
  home: string,
  fs: SessionFs
): Promise<void> {
  const provider = options.provider ?? API_PROVIDER;
  const lines = [
    `model_provider = ${toml(provider.id)}`,
    ...(options.model ? [`model = ${toml(options.model)}`] : []),
    ...(options.effort
      ? [`model_reasoning_effort = ${toml(options.effort)}`]
      : []),
    `approval_policy = "never"`,
    `sandbox_mode = "danger-full-access"`,
    ...(provider.settings ?? []),
    ...(prelude.compactInstructions
      ? [
          `compact_prompt = ${toml(`${CODEX_COMPACT_PROMPT}\n\n${prelude.compactInstructions}`)}`
        ]
      : []),
    "",
    `[model_providers.${provider.id}]`,
    ...provider.table,
    "",
    "[features]",
    `memories = ${prelude.memory !== null}`,
    "plugins = false"
  ];
  const mcp = [
    { name: "harness", url: `http://${SESSION_HOST}${SESSION_PATHS.tools}` },
    ...servers(prelude).offered
  ];
  for (const server of mcp) {
    lines.push(
      "",
      `[mcp_servers.${server.name}]`,
      `url = ${toml(server.url)}`,
      `default_tools_approval_mode = "approve"`
    );
  }
  const codex = `${home}/${CODEX_DIR}`;
  await fs.write(`${codex}/config.toml`, `${lines.join("\n")}\n`);
  for (const [path, content] of Object.entries(
    provider.files?.(Date.now()) ?? {}
  )) {
    if (path.startsWith("/") || path.split("/").includes(".."))
      throw new Error(
        `codex: the provider's file "${path}" is not a path under CODEX_HOME`
      );
    await fs.write(`${codex}/${path}`, content);
  }

  const skills = `${codex}/skills`;
  for (const name of await readJson<unknown[]>(
    fs,
    `${home}/${SKILLS_WRITTEN}`,
    []
  ))
    if (isName(name)) await fs.rm(`${skills}/${name}`);
  const written: string[] = [];
  for (const skill of prelude.definition.skills) {
    // `.system` is where Codex keeps its own.
    if (!isName(skill.name) || skill.name.startsWith(".")) continue;
    written.push(skill.name);
    for (const file of skill.files) {
      const path = relative(file.path);
      if (!path) continue;
      await fs.write(
        `${skills}/${skill.name}/${path}`,
        file.encoding === "base64" ? fromBase64(file.content) : file.content
      );
    }
  }
  await fs.write(`${home}/${SKILLS_WRITTEN}`, JSON.stringify(written));
}

/** A JSON-RPC message from the app-server, its fields unchecked. */
interface Message {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

type Answer = (
  result: Record<string, unknown>,
  error?: string
) => DriverSignal[];

/** An input or a compaction the adapter wrote, before it was sent. */
type Op =
  { kind: "input"; text: string; id: string } | { kind: "compact"; id: string };

/** How many finished root turns are remembered, for a response that arrives after its turn ended. */
const FINISHED_KEPT = 32;

/**
 * One app-server, from its handshake to its exit.
 *
 * **Every input is a `turn/start`.** Sent while a turn runs, it is folded into
 * that turn and the response names the running turn; sent after one ended, it
 * starts the next. So no input races a turn's end the way a steer would.
 *
 * **Inputs wait while the thread is not ready**: until its id is known, and
 * while a compaction waits or runs, since a turn started then would race it.
 *
 * **A compaction waits for the turn it would end.** Codex interrupts a running
 * turn to compact, so one is sent only once no root turn runs and no input is
 * on its way.
 *
 * **Only the root thread's turns answer.** A helper agent's thread runs beside
 * them and the transcript does not show it. An interrupt stops it too, and so
 * does the end of the run, since nothing would record its work after that.
 */
class CodexConnection implements DriverConnection {
  readonly #process: SessionProcess;
  readonly #write: (line: string) => void;
  readonly #start: ConnectionStart;
  #next = 1;
  readonly #pending = new Map<number, Answer>();
  #thread: string | undefined;
  /** Not ready: waiting for the thread, or for a compaction to finish. */
  #blocked = true;
  readonly #held: Op[] = [];
  /**
   * The compaction asked for: its line, if the adapter wrote one, whether it
   * brings in a new Definition, whether it was sent, and its turn once started.
   */
  #compaction:
    { id?: string; refresh: boolean; sent: boolean; turn?: string } | undefined;
  /** The root thread's running turn, known from its start or from the response that named it. */
  #turn: string | undefined;
  /** Inputs sent whose turn is not known yet. */
  readonly #inFlight = new Set<string>();
  /** Each running root turn's lines, and the text that would answer it. */
  readonly #turns = new Map<string, { lines: Set<string>; answer?: string }>();
  readonly #finished: string[] = [];
  /**
   * Answers of turns that ended naming no input while inputs were on their
   * way, by turn: one of those may yet be named as theirs.
   */
  readonly #unclaimed = new Map<string, DriverSignal>();
  /** An interrupt that came before the turn it stops was known. */
  #interruptWanted = false;
  /** The last run was stopped or has ended: an agent turn starting now is not its work. */
  #over = false;
  /** Threads the root started as its agents, or one of them did, by thread id, with the run that started each. */
  readonly #helpers = new Map<string, { name?: string; run?: string }>();
  /** Every other thread's running turn, by thread id. */
  readonly #running = new Map<string, { turn: string; stopping: boolean }>();
  /** What the transcript entries of the run being read are keyed under. */
  #keys: { run: string | undefined; texts: number; notes: number } = {
    run: undefined,
    texts: 0,
    notes: 0
  };
  /** Said with the next line read. */
  readonly #notices: DriverSignal[] = [];

  constructor(process: SessionProcess, start: ConnectionStart) {
    this.#process = process;
    this.#write = (line) => process.write(line);
    this.#start = start;
    for (const why of servers(start.prelude).skipped)
      this.#notices.push({ kind: "log", level: "warn", message: why });
    this.#request(
      "initialize",
      {
        clientInfo: {
          name: "dynamicagents",
          title: "Dynamic Agents",
          version: "1.0.0"
        },
        capabilities: { optOutNotificationMethods: OPTED_OUT }
      },
      (_, error) => {
        if (error)
          return this.#unusable(`Codex refused the handshake: ${error}`);
        this.#notify("initialized");
        return this.#open();
      }
    );
  }

  // An input comes from a run that is neither stopped nor over: the adapter
  // folds none into a run being stopped, and sends the next run's after this
  // one's end.
  input(text: string, id: string): void {
    this.#over = false;
    this.#send({ kind: "input", text, id });
  }

  compact(id: string): void {
    this.#over = false;
    this.#send({ kind: "compact", id });
  }

  interrupt(): DriverSignal[] {
    const signals: DriverSignal[] = [];
    const dropped = this.#held.splice(0);
    // A compaction still waiting for a turn to end goes with the run.
    const waiting = this.#compaction;
    if (waiting?.id !== undefined && !waiting.sent) {
      dropped.unshift({ kind: "compact", id: waiting.id });
      this.#compaction = undefined;
      this.#blocked = false;
    }
    for (const op of dropped)
      signals.push({ kind: "line", id: op.id, state: "cancelled" });
    const refreshing =
      this.#compaction?.refresh === true &&
      this.#compaction.turn === this.#turn;
    const stopping = this.#turn !== undefined && !refreshing && this.#thread;
    if (stopping) this.#interruptTurn(this.#thread!, this.#turn!);
    // An input on its way may yet start a turn of its own, once this one ends.
    if (
      this.#inFlight.size > 0 ||
      (this.#compaction?.id !== undefined && !this.#compaction.turn)
    ) {
      this.#interruptWanted = true;
    } else if (!stopping && dropped.length > 0) {
      // Nothing of the run reached Codex, so no turn will end to say so.
      signals.push({
        kind: "answer",
        text: "",
        error: "aborted",
        lines: dropped.map((op) => op.id)
      });
    }
    this.#over = true;
    this.#stopHelpers();
    return signals;
  }

  ended(): DriverSignal[] {
    this.#interruptWanted = false;
    this.#over = true;
    return this.#stopHelpers()
      .map((name) =>
        this.#noted({
          text: `Stopped ${name}, still working when the run ended`,
          detail: { title: "Agent", status: "error" }
        })
      )
      .flat();
  }

  read(line: string, run: string | undefined): DriverSignal[] {
    if (run !== this.#keys.run) this.#keys = { run, texts: 0, notes: 0 };
    const signals = this.#notices.splice(0);
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      signals.push({
        kind: "log",
        level: "warn",
        message: `the app-server wrote a line that is not JSON: ${line.slice(0, 200)}`
      });
      return signals;
    }
    const method = typeof message.method === "string" ? message.method : "";
    if (message.id !== undefined && !method) {
      const answer = this.#pending.get(message.id as number);
      this.#pending.delete(message.id as number);
      const error = record(message.error);
      if (answer)
        signals.push(
          ...answer(
            record(message.result),
            message.error === undefined
              ? undefined
              : (str(error.message) ?? "refused")
          )
        );
    } else if (message.id !== undefined) {
      // Nothing waits on a person who is not there: an approval, a question
      // for the user, a token refresh.
      this.#write(
        JSON.stringify({
          id: message.id,
          error: {
            code: -32601,
            message: `${method} is not answered in a harness session`
          }
        })
      );
      signals.push({
        kind: "log",
        level: "info",
        message: `declined the app-server's ${method}`
      });
    } else if (method) {
      signals.push(...this.#notification(method, record(message.params)));
    }
    return signals;
  }

  #send(op: Op): void {
    if (this.#blocked) this.#held.push(op);
    else this.#dispatch(op);
  }

  /** Send what waited, up to the first compaction, which blocks again. */
  #flush(): DriverSignal[] {
    while (!this.#blocked && this.#held.length > 0)
      this.#dispatch(this.#held.shift()!);
    return [];
  }

  #dispatch(op: Op): void {
    if (op.kind === "compact" || op.text.trim() === COMPACT_INPUT) {
      this.#compact(op.id, false);
      return;
    }
    const { id, text } = op;
    this.#inFlight.add(id);
    this.#request(
      "turn/start",
      {
        threadId: this.#thread,
        input: [{ type: "text", text, text_elements: [] }],
        clientUserMessageId: id
      },
      (result, error) => {
        this.#inFlight.delete(id);
        const turn = error ? undefined : str(record(result.turn).id);
        if (turn && !this.#finished.includes(turn)) {
          // Running, though its `turn/started` may be yet to come.
          this.#turn = turn;
          this.#turnOf(turn).lines.add(id);
          this.#interruptIfWanted(turn);
          return this.#settleUnclaimed();
        }
        this.#compactIfIdle();
        if (error)
          return [
            { kind: "line", id, state: "completed" },
            { kind: "answer", text: "", error, lines: [id] },
            ...this.#settleUnclaimed()
          ];
        if (!turn) return this.#settleUnclaimed();
        // Folded into a turn that has ended since: its answer is this input's.
        const answer = this.#unclaimed.get(turn);
        this.#unclaimed.delete(turn);
        return [
          { kind: "line", id, state: "completed" },
          ...(answer ? [{ ...answer, lines: [id] } as DriverSignal] : []),
          ...this.#settleUnclaimed()
        ];
      }
    );
  }

  /** A compaction: one of the adapter's, under `id`, or the one that brings in a new Definition. */
  #compact(id: string | undefined, refresh: boolean): void {
    this.#blocked = true;
    this.#compaction = { ...(id ? { id } : {}), refresh, sent: false };
    this.#compactIfIdle();
  }

  /**
   * Send the compaction waiting, once nothing would be interrupted by it.
   * Inputs wait meanwhile, so the next root turn to start is its own.
   */
  #compactIfIdle(): void {
    const compaction = this.#compaction;
    if (
      !compaction ||
      compaction.sent ||
      this.#turn !== undefined ||
      this.#inFlight.size > 0
    )
      return;
    compaction.sent = true;
    // Its line starts now, which tells the adapter an answer before it was not the run's last.
    if (compaction.id)
      this.#notices.push({ kind: "line", id: compaction.id, state: "started" });
    this.#request(
      "thread/compact/start",
      { threadId: this.#thread },
      (_, error) =>
        error ? this.#compacted(`Codex refused to compact: ${error}`) : []
    );
  }

  /** The compaction ended, as `error` when it failed. */
  #compacted(error?: string): DriverSignal[] {
    const compaction = this.#compaction;
    this.#compaction = undefined;
    const signals: DriverSignal[] = [];
    if (compaction?.id) {
      signals.push(
        { kind: "line", id: compaction.id, state: "completed" },
        {
          kind: "answer",
          text: "",
          lines: [compaction.id],
          ...(error ? { error } : {})
        }
      );
    }
    if (compaction?.refresh) {
      if (error) {
        // Unnamed, so the adapter replaces this process at the next run, which
        // tries again. This run goes on, on the Definition it had.
        signals.push(
          {
            kind: "log",
            level: "warn",
            message: `the conversation keeps its old soul: ${error}`
          },
          ...this.#noted({
            text: "Could not compact the conversation to apply the agent's new Definition, so this run keeps the one it had",
            detail: { title: "Session", status: "error" }
          })
        );
      } else {
        signals.push(
          { kind: "conversation", id: this.#thread! },
          ...this.#noted({
            text: "Compacted the conversation to apply the agent's new Definition",
            detail: { title: "Session", status: "ok" }
          })
        );
      }
    }
    this.#blocked = false;
    return [...signals, ...this.#flush()];
  }

  /** Resume the conversation, or start one. */
  #open(): DriverSignal[] {
    const resume = this.#start.resume;
    if (!resume) return this.#startThread([]);
    this.#request(
      "thread/resume",
      {
        threadId: resume,
        excludeTurns: true,
        ...this.#soul()
      },
      (result, error) => {
        if (error) {
          return this.#startThread([
            {
              kind: "log",
              level: "warn",
              message: `Codex could not resume ${resume}, so this run starts a new conversation: ${error}`
            },
            ...this.#noted({
              text: "Could not resume the conversation, so this one starts anew",
              detail: { title: "Session", status: "error" }
            })
          ]);
        }
        this.#thread = str(record(result.thread).id) ?? resume;
        if (!this.#start.definitionChanged) {
          this.#blocked = false;
          return [{ kind: "conversation", id: this.#thread }, ...this.#flush()];
        }
        // A resumed thread keeps the soul it started with until it compacts.
        // A compaction the adapter asked for does it, and one is started if not.
        const first = this.#held[0];
        if (first?.kind === "compact" || first?.text.trim() === COMPACT_INPUT) {
          this.#held.shift();
          this.#compact(first.id, true);
        } else this.#compact(undefined, true);
        return [];
      }
    );
    return [];
  }

  #startThread(before: DriverSignal[]): DriverSignal[] {
    this.#request("thread/start", this.#soul(), (result, error) => {
      const thread = str(record(result.thread).id);
      if (error || !thread)
        return this.#unusable(
          `Codex could not start a conversation: ${error ?? "no thread in its answer"}`
        );
      this.#thread = thread;
      this.#blocked = false;
      return [{ kind: "conversation", id: thread }, ...this.#flush()];
    });
    return before;
  }

  /**
   * No thread to send anything to: what waits is answered with `why`, and the
   * process is ended so that the next run starts another rather than wait here.
   */
  #unusable(why: string): DriverSignal[] {
    const failed = this.#held.splice(0);
    this.#process.kill();
    return [
      { kind: "log", level: "error", message: why },
      ...failed.map((op): DriverSignal => ({
        kind: "line",
        id: op.id,
        state: "completed"
      })),
      ...(failed.length > 0
        ? [
            {
              kind: "answer" as const,
              text: "",
              error: why,
              lines: failed.map((op) => op.id)
            }
          ]
        : [])
    ];
  }

  #soul(): { developerInstructions?: string } {
    const soul = this.#start.prelude.definition.soul;
    return soul ? { developerInstructions: soul } : {};
  }

  #notification(
    method: string,
    params: Record<string, unknown>
  ): DriverSignal[] {
    const thread = str(params.threadId);
    const root = thread !== undefined && thread === this.#thread;
    switch (method) {
      case "turn/started": {
        const turn = str(record(params.turn).id);
        if (!thread || !turn) return [];
        if (!root) {
          this.#running.set(thread, { turn, stopping: false });
          return this.#stopIfLate(thread);
        }
        this.#turn = turn;
        this.#turnOf(turn);
        if (this.#compaction?.sent && !this.#compaction.turn)
          this.#compaction.turn = turn;
        this.#interruptIfWanted(turn);
        return [];
      }
      case "turn/completed":
        return this.#turnCompleted(thread, root, record(params.turn));
      case "thread/started": {
        const started = str(record(params.thread).id);
        if (!started || started === this.#thread) return [];
        return [
          {
            kind: "log",
            level: "info",
            message: `a thread started beside the conversation: ${started}${this.#helpers.has(started) ? " (an agent it started)" : ""}`
          }
        ];
      }
      case "item/started": {
        const item = record(params.item);
        // An agent given work may start on it before the item that says so completes.
        const learnt =
          root || this.#helpers.has(thread ?? "")
            ? this.#learnHelpers(item, root ? undefined : thread)
            : [];
        return root ? [...learnt, ...this.#itemStarted(item, params)] : learnt;
      }
      case "item/completed":
        return this.#itemCompleted(
          thread,
          root,
          record(params.item),
          str(params.turnId)
        );
      case "turn/plan/updated": {
        const turn = str(params.turnId);
        if (!root || !turn) return [];
        return this.#noted(planCard(turn, params.plan));
      }
      case "error": {
        const error = str(record(params.error).message) ?? "unknown error";
        if (root && params.willRetry === true)
          return this.#noted({
            text: `retrying the model call: ${error}`,
            detail: { title: "Session", status: "error" }
          });
        return [
          {
            kind: "log",
            level: "warn",
            message: `Codex reported an error${root ? "" : ` on ${thread ?? "no thread"}`}: ${error}`
          }
        ];
      }
      case "thread/tokenUsage/updated":
        return [
          {
            kind: "log",
            level: "info",
            message: `tokens on ${root ? "the conversation" : this.#helpers.has(thread ?? "") ? `agent ${thread}` : `thread ${thread}`}: ${JSON.stringify(record(params.tokenUsage).last ?? {})}`
          }
        ];
      case "account/rateLimits/updated":
        return [
          {
            kind: "log",
            level: "info",
            message: `rate limits: ${JSON.stringify(params.rateLimits ?? {})}`
          }
        ];
      case "warning":
      case "configWarning":
      case "deprecationNotice":
        return [
          {
            kind: "log",
            level: "warn",
            message: `Codex ${method}: ${str(params.message) ?? str(params.summary) ?? JSON.stringify(params)}${str(params.details) ? ` (${str(params.details)})` : ""}`
          }
        ];
      default:
        return [];
    }
  }

  #turnCompleted(
    thread: string | undefined,
    root: boolean,
    turn: Record<string, unknown>
  ): DriverSignal[] {
    const id = str(turn.id);
    if (!thread || !id) return [];
    if (!root) {
      if (this.#running.get(thread)?.turn === id) this.#running.delete(thread);
      return [];
    }
    if (this.#turn === id) this.#turn = undefined;
    this.#finished.push(id);
    if (this.#finished.length > FINISHED_KEPT) this.#finished.shift();
    const state = this.#turns.get(id) ?? { lines: new Set<string>() };
    this.#turns.delete(id);
    const error =
      turn.status === "interrupted"
        ? "aborted"
        : turn.status === "failed"
          ? (str(record(turn.error).message) ?? "the turn failed")
          : undefined;
    if (this.#compaction?.turn === id) return this.#compacted(error);
    this.#compactIfIdle();
    // A message it finished is the run's work, though the turn did not end well.
    const kept = error && state.answer ? [this.#text(state.answer)] : [];
    const lines = [...state.lines];
    const answer: DriverSignal = {
      kind: "answer",
      text: error ? "" : (state.answer ?? ""),
      lines,
      ...(error ? { error } : {})
    };
    if (lines.length === 0 && this.#inFlight.size > 0) {
      this.#unclaimed.set(id, answer);
      return kept;
    }
    return [
      ...kept,
      ...lines.map((line): DriverSignal => ({
        kind: "line",
        id: line,
        state: "completed"
      })),
      answer
    ];
  }

  /** Once no input is on its way, a turn none of them named was Codex's own. */
  #settleUnclaimed(): DriverSignal[] {
    if (this.#inFlight.size > 0 || this.#unclaimed.size === 0) return [];
    const own = [...this.#unclaimed.values()];
    this.#unclaimed.clear();
    return own;
  }

  #itemStarted(item: Item, params: Record<string, unknown>): DriverSignal[] {
    if (item.type === "userMessage") {
      const id = str(item.clientId);
      const turn = str(params.turnId);
      if (!id) return [];
      if (turn) this.#turnOf(turn).lines.add(id);
      return [{ kind: "line", id, state: "started" }];
    }
    const card = itemStartedCard(item);
    return card ? this.#noted(card) : [];
  }

  #itemCompleted(
    thread: string | undefined,
    root: boolean,
    item: Item,
    turn: string | undefined
  ): DriverSignal[] {
    // The agents the root starts, and the ones they start in turn.
    const stopped =
      root || this.#helpers.has(thread ?? "")
        ? this.#learnHelpers(item, root ? undefined : thread)
        : [];
    if (!root) return stopped;
    if (item.type === "agentMessage")
      return [...stopped, ...this.#said(item, turn)];
    if (item.type === "userMessage") return stopped;
    const card = itemCompletedCard(item);
    return card ? [...stopped, ...this.#noted(card)] : stopped;
  }

  /**
   * The agents an item names. One is the work of the run that last gave it
   * some: its spawn, or a follow-up task, which Codex reports as the root's
   * `interacted` activity. A report of how one is doing leaves it with that run.
   * Work an agent gives is its own run's, however late it is announced, and
   * not the work of the run being read: `from` is that agent's thread.
   */
  #learnHelpers(item: Item, from?: string): DriverSignal[] {
    const run =
      from === undefined ? this.#keys.run : this.#helpers.get(from)?.run;
    const learnt: string[] = [];
    if (item.type === "subAgentActivity") {
      const thread = str(item.agentThreadId);
      if (thread) {
        const known = this.#helpers.get(thread);
        const given = item.kind === "started" || item.kind === "interacted";
        this.#helpers.set(thread, {
          run: known && !given ? known.run : run,
          ...(known?.name ? { name: known.name } : {}),
          ...(str(item.agentPath) ? { name: str(item.agentPath) } : {})
        });
        learnt.push(thread);
      }
    } else if (
      item.type === "collabAgentToolCall" &&
      Array.isArray(item.receiverThreadIds)
    ) {
      const given = WORK_CALLS.has(str(item.tool) ?? "");
      for (const thread of item.receiverThreadIds) {
        if (typeof thread !== "string") continue;
        const known = this.#helpers.get(thread);
        if (known && !given) continue;
        this.#helpers.set(thread, { ...known, run });
        learnt.push(thread);
      }
    }
    // Its turn may have started before the root named it.
    return learnt.flatMap((thread) => this.#stopIfLate(thread));
  }

  /**
   * An agent's turn running outside the run that started it: one that started
   * after that run was stopped or ended, or between runs. Nothing would record
   * its work, so it is stopped as the run's own were.
   */
  #stopIfLate(thread: string): DriverSignal[] {
    const helper = this.#helpers.get(thread);
    const running = this.#running.get(thread);
    if (!helper || !running || running.stopping) return [];
    const run = this.#keys.run;
    if (!this.#over && run !== undefined && helper.run === run) return [];
    running.stopping = true;
    this.#interruptTurn(thread, running.turn);
    return [
      {
        kind: "log",
        level: "info",
        message: `stopped ${helper.name ?? `agent ${thread}`}, which started working outside its run`
      }
    ];
  }

  /**
   * A message of the root thread. One sent to the person mid-turn
   * (`delivery: "async"`, the phase of an answer) is the run's ask when it
   * carries questions, and is otherwise said, as commentary is. Any other is
   * what the turn would answer, until a later one takes its place, when it is
   * said instead.
   */
  #said(item: Item, turnId: string | undefined): DriverSignal[] {
    const id = str(item.id);
    const ask = item.delivery === "async" ? askOf(item.questions) : undefined;
    if (id && ask) return [{ kind: "ask", id: `codex:${id}`, ask }];
    const text = str(item.text);
    if (!text) return [];
    if (item.delivery === "async")
      return [
        this.#text(text),
        {
          kind: "log",
          level: "info",
          message:
            "Codex messaged the person mid-turn: said, and not recorded as a question"
        }
      ];
    if (item.phase === "commentary" || !turnId) return [this.#text(text)];
    const turn = this.#turnOf(turnId);
    const was = turn.answer;
    turn.answer = text;
    return was ? [this.#text(was)] : [];
  }

  #text(text: string): DriverSignal {
    return {
      kind: "text",
      text,
      key: `${this.#keys.run ?? "codex"}:text:${this.#keys.texts++}`
    };
  }

  /** A transcript entry, which only a run has. */
  #noted(card: Card): DriverSignal[] {
    if (this.#keys.run === undefined) return [];
    return [
      {
        kind: "note",
        note: {
          key: `${this.#keys.run}:codex:${this.#keys.notes++}`,
          text: card.text,
          detail: card.detail
        }
      }
    ];
  }

  /** Interrupt every agent's turn still running, and name each one stopped. */
  #stopHelpers(): string[] {
    const stopped: string[] = [];
    for (const [thread, running] of this.#running) {
      if (running.stopping || !this.#helpers.has(thread)) continue;
      running.stopping = true;
      this.#interruptTurn(thread, running.turn);
      stopped.push(this.#helpers.get(thread)?.name ?? `agent ${thread}`);
    }
    return stopped;
  }

  /** Each turn an input on its way starts is stopped, until none is on its way. */
  #interruptIfWanted(turn: string): void {
    if (!this.#interruptWanted || !this.#thread) return;
    if (this.#inFlight.size === 0) this.#interruptWanted = false;
    this.#interruptTurn(this.#thread, turn);
  }

  /** A turn that already ended answers "no active turn", which changes nothing. */
  #interruptTurn(thread: string, turn: string): void {
    this.#request(
      "turn/interrupt",
      { threadId: thread, turnId: turn },
      () => []
    );
  }

  #turnOf(turn: string): { lines: Set<string>; answer?: string } {
    let state = this.#turns.get(turn);
    if (!state) {
      state = { lines: new Set() };
      this.#turns.set(turn, state);
    }
    return state;
  }

  #request(method: string, params: unknown, answer: Answer): void {
    const id = this.#next++;
    this.#pending.set(id, answer);
    this.#write(JSON.stringify({ id, method, params }));
  }

  #notify(method: string): void {
    this.#write(JSON.stringify({ method }));
  }
}

/**
 * A TOML basic string. JSON's escapes are TOML's, but for DEL, which TOML
 * escapes and JSON does not, and a lone surrogate, which neither can carry.
 */
function toml(value: string): string {
  return JSON.stringify(
    value.replace(
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
      "�"
    )
  ).replace(/\x7f/g, "\\u007f");
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * The questions Codex's own tool asked (`request_user_input_async`), as core's
 * `ask_user` takes them. Two options or more are a choice, beside which the
 * gate always takes typed words, as Codex tells its model the person may; a
 * single one is a suggestion, written into the question.
 */
function askOf(questions: unknown): HarnessAsk | undefined {
  if (!Array.isArray(questions)) return undefined;
  const asked: HarnessQuestion[] = [];
  for (const q of questions as { title?: unknown; options?: unknown }[]) {
    const title = str(q?.title)?.trim();
    if (!title) continue;
    const options = (Array.isArray(q.options) ? q.options : [])
      .map((o) => str(o)?.trim())
      .filter((o): o is string => !!o);
    asked.push(
      options.length > 1
        ? { question: title, options: options.map((label) => ({ label })) }
        : {
            question:
              options.length === 1
                ? `${title} (suggested: ${options[0]})`
                : title
          }
    );
  }
  return asked.length > 0 ? { questions: asked } : undefined;
}

async function readJson<T>(fs: SessionFs, path: string, absent: T): Promise<T> {
  if (!(await fs.stat(path))) return absent;
  try {
    return JSON.parse(new TextDecoder().decode(await fs.read(path))) as T;
  } catch {
    return absent;
  }
}

/** A folder name a skill may have: one segment, not a dot one. */
function isName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name !== "" &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\")
  );
}

/** `path` as one under a skill's folder, or `undefined` for one that climbs out. */
function relative(path: string): string | undefined {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return undefined;
    parts.push(part);
  }
  return parts.length === 0 ? undefined : parts.join("/");
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
