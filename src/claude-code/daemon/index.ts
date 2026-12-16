/**
 * `@dynamicagents/agents-plugins/claude-code/daemon` — Claude Code as a
 * session sandbox's CLI: the driver `serveSandboxDaemon` runs one long-lived
 * `claude -p --input-format stream-json` with. Node-only, like the daemon it
 * plugs into.
 *
 * The parse is this package's (`../events.ts`), not the harness preset's,
 * because a transcript card reads a tool's own record of what it did and the
 * preset keeps only the text.
 *
 * A bundler marks `cloudflare:*` external. The cards reach core's `/artifacts`,
 * whose other modules import `cloudflare:workers`; core is `sideEffects: false`,
 * so they are dropped, but only once the import resolves.
 */
import type {
  DriverConnection,
  DriverSignal,
  SessionDriver,
  SessionFs
} from "../../sandbox/daemon/session-adapter.js";
import type { RunPrelude } from "../../sandbox/session/wire.js";
import {
  COMPACT_INPUT,
  SESSION_HOST,
  SESSION_PATHS
} from "../../sandbox/constants.js";
import type { EffortLevel } from "../config.js";
import {
  parseStream,
  toProgress,
  type ClaudeCodeEvent,
  type ClaudeCodeResult
} from "../events.js";
import { CLAUDE_CODE_PROMPT_CACHE_ENV } from "../cache.js";
import { VERIFIED_CLAUDE_CODE_VERSION } from "../verified.js";

export interface ClaudeCodeDriverOptions {
  /** Reported in the daemon's `hello`, and what the sandbox's config names as its adapter. */
  id?: string;
  /** Unset, the CLI picks its own. */
  model?: string;
  /** See {@link EffortLevel}. */
  effort?: EffortLevel;
  /** Who the session's own commits are attributed to: every git it starts, a submodule's and an amend's included. */
  author?: { name: string; email: string };
  /** Caps on the CLI's own subagent tree, which the run's transcript does not show. */
  maxSubagentDepth?: number;
  maxConcurrentSubagents?: number;
  /**
   * More environment for the session. Never a credential: it is the
   * container's. Where the model is and what the CLI signs in with are the
   * sandbox's egress rule's (`../egress.ts`), so those keys are refused here.
   */
  env?: Readonly<Record<string, string>>;
}

/** What decides where the CLI's model calls go and what they carry. */
const EGRESS_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN"
];

/** The session's own files, under its home: none of them mirrored. */
const HARNESS_DIR = ".harness";

/** Claude Code, as a session sandbox runs it. */
export function claudeCodeDriver(
  options: ClaudeCodeDriverOptions = {}
): SessionDriver {
  // Moved, the conversations land outside `.claude/projects`, which is all the
  // sandbox mirrors, and a lost container could not resume one.
  if (options.env && "CLAUDE_CONFIG_DIR" in options.env) {
    throw new Error(
      "claude-code: CLAUDE_CONFIG_DIR cannot be set through `env`: each session " +
        "keeps its conversations under its own home's .claude/projects, which " +
        "is what the sandbox keeps for a lost container to resume from"
    );
  }
  const egress = EGRESS_KEYS.filter((key) => key in (options.env ?? {}));
  if (egress.length > 0) {
    throw new Error(
      `claude-code: ${egress.join(", ")} cannot be set through \`env\`: the ` +
        "sandbox's egress rule for the model's host sets them, and its own " +
        "host is the only one the container can send a credential to"
    );
  }
  return {
    id: options.id ?? "claude-code",
    version: VERIFIED_CLAUDE_CODE_VERSION,
    label: "Claude Code",
    stateDirs: [".claude/projects"],
    memoryDir: (home) => `${home}/${HARNESS_DIR}/memory`,
    render,
    command: ({ home, prelude, resume }) => ({
      argv: argv(options, home, prelude, resume),
      env: sessionEnv(options)
    }),
    connect
  };
}

/**
 * stream-json needs no handshake, and every line it writes belongs to a run:
 * one between runs is a turn the CLI started itself, which nobody is waiting
 * for, so it is not read.
 */
function connect(process: { write(line: string): void }): DriverConnection {
  let current:
    { run: string; read: (line: string) => DriverSignal[] } | undefined;
  const input = (text: string, id: string) =>
    process.write(
      JSON.stringify({
        type: "user",
        message: { role: "user", content: text },
        parent_tool_use_id: null,
        uuid: id
      })
    );
  return {
    input,
    compact: (id) => input(COMPACT_INPUT, id),
    // `cancel_queued`, or the lines steered in and not yet read run at once as
    // a turn nobody is waiting for.
    interrupt: () => {
      process.write(
        JSON.stringify({
          type: "control_request",
          request_id: `interrupt:${crypto.randomUUID()}`,
          request: { subtype: "interrupt", cancel_queued: true }
        })
      );
      return [];
    },
    ended: () => [],
    read: (line, run) => {
      if (run === undefined) return [];
      if (current?.run !== run) current = { run, read: reader(run) };
      return current.read(line);
    }
  };
}

/**
 * The process, which outlives the run that starts it.
 *
 * `bypassPermissions`, because `-p` is headless and its headless path denies
 * whatever another mode would ask about: Write, Edit and every Bash command. A
 * session on any other mode reads the checkout and changes nothing. What makes
 * that acceptable is the container: it holds no credential, which the egress
 * swaps in on the Worker side, and it already runs a cloned repository's
 * install scripts and tests.
 *
 * `--system-prompt-snapshot off`, because by default a conversation keeps the
 * system prompt and tool list its first request had, through every resume
 * until it is compacted: a resumed process given a new soul and new servers
 * still sent the old ones. Off, the resume sends the new, and within one
 * process both stay byte-identical, so the prompt cache holds.
 *
 * No `--bare`, and no override of a cloned repository's settings: its
 * `CLAUDE.md`, skills and hooks are what make the agent good at it.
 */
function argv(
  options: ClaudeCodeDriverOptions,
  home: string,
  prelude: RunPrelude,
  resume: string | undefined
): string[] {
  const args = [
    "claude",
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "bypassPermissions",
    "--system-prompt-snapshot",
    "off"
  ];
  if (options.model) args.push("--model", options.model);
  if (options.effort) args.push("--effort", options.effort);
  if (resume) args.push("--resume", resume);
  // A file, not the text: one argument is capped at 128 KiB, and holds no NUL.
  if (prelude.definition.soul)
    args.push("--append-system-prompt-file", `${home}/${SOUL_FILE}`);
  args.push("--mcp-config", `${home}/${HARNESS_DIR}/mcp.json`);
  return args;
}

/**
 * The session's environment. No autoupdate: the image is pinned, and an update
 * would move the wire shape the egress and the parser are written against. No
 * nonessential traffic: telemetry and feature-flag fetches, off at the source.
 *
 * Git's identity is an environment, not a `git config`: every git the session
 * starts inherits it, and it outranks every config level. Both pairs, because
 * an amend or a rebase keeps the author and stamps a fresh committer. Applied
 * after `env`, so the four keys are one answer.
 *
 * The prompt cache's hour (`../cache.ts`) is applied after `env` too: the
 * session times its idle compaction to it.
 *
 * Where the model is and the placeholder credential are the egress rule's
 * `env`, which the daemon's own environment carries to every turn.
 */
function sessionEnv(options: ClaudeCodeDriverOptions): Record<string, string> {
  const author = options.author;
  return {
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ...(options.maxSubagentDepth === undefined
      ? {}
      : {
          CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: String(options.maxSubagentDepth)
        }),
    ...(options.maxConcurrentSubagents === undefined
      ? {}
      : {
          CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: String(
            options.maxConcurrentSubagents
          )
        }),
    ...options.env,
    ...CLAUDE_CODE_PROMPT_CACHE_ENV,
    ...(author
      ? {
          GIT_AUTHOR_NAME: author.name,
          GIT_AUTHOR_EMAIL: author.email,
          GIT_COMMITTER_NAME: author.name,
          GIT_COMMITTER_EMAIL: author.email
        }
      : {})
  };
}

/** The soul, which the CLI appends to its system prompt. */
const SOUL_FILE = `${HARNESS_DIR}/soul.md`;
/** Which skill folders the last render wrote, so a skill the Definition dropped goes too. */
const SKILLS_WRITTEN = `${HARNESS_DIR}/skills.json`;
/** What the `PreCompact` hook prints: the deployment's instructions for a compaction. */
const COMPACT_FILE = `${HARNESS_DIR}/compact.md`;

/**
 * The Definition, in the home: the servers the CLI is launched with, the
 * skills under `.claude/skills`, and the user settings this driver owns, merged
 * into whatever the image's skeleton put there.
 *
 * `harness` is core's tools at the session host, loaded up front (`alwaysLoad`)
 * so `ask_user` is offered directly; every other server stays behind the CLI's
 * tool search. A Definition server named `harness` is left out, since that name
 * is the session's own.
 */
async function render(
  prelude: RunPrelude,
  home: string,
  fs: SessionFs
): Promise<void> {
  const servers: Record<string, unknown> = {};
  for (const server of prelude.definition.mcpServers) {
    if (server.name === "harness") continue;
    servers[server.name] = {
      type: server.transport === "sse" ? "sse" : "http",
      url: server.url
    };
  }
  servers.harness = {
    type: "http",
    url: `http://${SESSION_HOST}${SESSION_PATHS.tools}`,
    alwaysLoad: true
  };
  await fs.write(
    `${home}/${HARNESS_DIR}/mcp.json`,
    JSON.stringify({ mcpServers: servers })
  );

  const skills = `${home}/.claude/skills`;
  for (const name of await readJson<unknown[]>(
    fs,
    `${home}/${SKILLS_WRITTEN}`,
    []
  ))
    if (isName(name)) await fs.rm(`${skills}/${name}`);
  const written: string[] = [];
  for (const skill of prelude.definition.skills) {
    if (!isName(skill.name)) continue;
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

  const soul = `${home}/${SOUL_FILE}`;
  if (prelude.definition.soul) await fs.write(soul, prelude.definition.soul);
  else await fs.rm(soul);

  const compact = `${home}/${COMPACT_FILE}`;
  if (prelude.compactInstructions)
    await fs.write(compact, prelude.compactInstructions);
  else await fs.rm(compact);
  const settingsPath = `${home}/.claude/settings.json`;
  const settings = await readJson<Record<string, unknown>>(
    fs,
    settingsPath,
    {}
  );
  await fs.write(
    settingsPath,
    JSON.stringify(
      ownSettings(settings, {
        memory:
          prelude.memory === null ? undefined : `${home}/${HARNESS_DIR}/memory`,
        compact: prelude.compactInstructions ? compact : undefined
      })
    )
  );
}

/**
 * `settings` with this driver's keys set: memory at `memory`, or off, which
 * leaves its index out of every request; and a `PreCompact` hook printing
 * `compact`, which reaches the summary request of a `/compact` and of the
 * CLI's own compaction alike. The hook is found again by its command, so a
 * render replaces it rather than adding another.
 */
function ownSettings(
  settings: Record<string, unknown>,
  own: { memory: string | undefined; compact: string | undefined }
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...settings };
  delete next.autoMemoryDirectory;
  delete next.autoMemoryEnabled;
  if (own.memory) next.autoMemoryDirectory = own.memory;
  else next.autoMemoryEnabled = false;
  const hooks = {
    ...(settings.hooks as Record<string, unknown> | undefined)
  };
  const marker = `/${COMPACT_FILE}`;
  const theirs = (
    Array.isArray(hooks.PreCompact) ? (hooks.PreCompact as unknown[]) : []
  ).filter((entry) => !JSON.stringify(entry).includes(marker));
  const preCompact = own.compact
    ? [
        ...theirs,
        { hooks: [{ type: "command", command: `cat '${own.compact}'` }] }
      ]
    : theirs;
  if (preCompact.length > 0) hooks.PreCompact = preCompact;
  else delete hooks.PreCompact;
  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

/**
 * One run's reader, its transcript keys under `prefix`, so they are unique in
 * the session. Text the model writes on its way to a tool reaches the person
 * as it is written, the way `think`'s does; text that ends a turn is the turn's
 * answer, and the adapter decides whether it is the run's.
 */
function reader(prefix: string): (line: string) => DriverSignal[] {
  let notes = 0;
  let texts = 0;
  let held: string | undefined;
  let thinkingFrom: number | undefined;
  return (line) => {
    const parsed = parseStream(`${line}\n`, {
      now: Date.now(),
      ...(thinkingFrom === undefined ? {} : { thinkingFrom })
    });
    thinkingFrom = parsed.thinkingFrom;
    const signals: DriverSignal[] = [];
    const noted: ClaudeCodeEvent[] = [];
    for (const event of parsed.events) {
      switch (event.kind) {
        case "init":
          signals.push({ kind: "conversation", id: event.sessionId });
          break;
        case "lifecycle":
          signals.push({ kind: "line", id: event.id, state: event.state });
          break;
        case "control":
          if (!event.ok)
            signals.push({
              kind: "log",
              level: "warn",
              message: `the CLI refused ${event.requestId}: ${event.error ?? "no reason given"}`
            });
          break;
        case "text":
          held = held === undefined ? event.text : `${held}\n\n${event.text}`;
          break;
        case "toolUse":
          if (held !== undefined) {
            signals.push({
              kind: "text",
              text: held,
              key: `${prefix}:text:${texts++}`
            });
            held = undefined;
          }
          noted.push(event);
          break;
        case "result":
          held = undefined;
          signals.push(answer(event.result));
          noted.push(event);
          break;
        default:
          noted.push(event);
      }
    }
    for (const note of toProgress(noted, notes)) {
      notes += 1;
      signals.push({
        kind: "note",
        note: { ...note, key: `${prefix}:${note.key}` }
      });
    }
    if (parsed.skipped > 0)
      signals.push({
        kind: "log",
        level: "warn",
        message: `a stream line was not recognised: ${parsed.sample ?? ""}`
      });
    return signals;
  };
}

/** A turn's answer, or why it has none. */
function answer(result: ClaudeCodeResult): DriverSignal {
  const lines = result.userMessageUuids
    ? { lines: result.userMessageUuids }
    : {};
  if (result.subtype === "success" && !result.isError)
    return { kind: "answer", text: result.text, ...lines };
  const why =
    result.errors?.join("; ") ||
    result.text ||
    (result.apiErrorStatus === null ? "" : `API ${result.apiErrorStatus}`);
  return {
    kind: "answer",
    text: result.text,
    ...lines,
    error:
      [result.subtype === "success" ? "" : result.subtype, why]
        .filter(Boolean)
        .join(": ") || "error"
  };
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
