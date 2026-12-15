#!/usr/bin/env node
/**
 * Does a Claude Code version work with this package's session driver, egress
 * rule and stream parser? The check a version bump needs, run without a
 * container.
 *
 *   npm run probe:claude-code                   the registry's `latest`
 *   npm run probe:claude-code -- <version>      a version, or any dist-tag
 *   npm run probe:claude-code -- --record       and make it the verified one
 *   npm run probe:claude-code -- --live         AI Gateway, not a fake Anthropic
 *   npm run probe:claude-code -- --keep         keep the temporary directory
 *
 * It stands in for the sandbox. The CLI is installed into a temporary
 * directory and run by the real session adapter and Claude Code driver, as an
 * image's daemon runs it: one long-lived process per session, with the run's
 * Definition rendered into the session's home. The prelude and memory come
 * from a stand-in for the session host. The CLI's traffic goes to the
 * placeholder hosts over plain HTTP, through a local proxy standing in for the
 * platform's interception: Anthropic's through the real `sandboxEgress` and
 * `claudeCodeEgress` to an `AI` binding, which is a fake Anthropic, or with
 * `--live` AI Gateway's REST endpoint for the gateway `AI_GATEWAY` (default
 * `default`) on `CLOUDFLARE_ACCOUNT_ID`, authorized by `AI_GATEWAY_TOKEN`; and
 * the session's own tools to a minimal MCP server.
 *
 * Offline, one session runs: a plain run; an input steered in while a tool
 * runs; one sent while the answer streams; an abort with an input queued
 * behind it; a new Definition version, which respawns the CLI on the same
 * conversation; and `/compact`. Then the session opens again on an empty disk
 * from what the adapter kept, as in a new container, and resumes; and a
 * session whose conversation is gone makes no model call. `--live` runs the
 * plain run, the new version, the new container and the missing conversation:
 * the rest is scripted by the fake.
 *
 * A failed check exits 1. What differs from the recorded capture is reported
 * and is not a failure: it is what a reviewer reads before taking the bump.
 * `--record` writes the capture and the verified version, and only a passing,
 * offline run may: a live run's traffic depends on the account it ran on.
 *
 * What this cannot see is the container itself: the agent user, the
 * platform's interception of the placeholder hosts, the daemon's own `fetch`
 * to the session host, the `AI` binding itself. AGENTS.md's "Updating Claude
 * Code" says what covers those.
 *
 * Needs `npm` on the PATH, and reads `dist/`, so the npm script builds first.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import http from "node:http";
import { register } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CAPTURE = path.join(root, "test/fixtures/claude-code-probe-capture.json");
const VERIFIED = path.join(root, "src/claude-code/verified.ts");
const PACKAGE = "@anthropic-ai/claude-code";
const HOST = "api.anthropic.com";
const REPLY = "probe-ok";
const RUN_TIMEOUT_MS = 120_000;
/** How long the probe waits for something the CLI is expected to say. */
const SAY_TIMEOUT_MS = 60_000;

/** Text that, found in a request, says what reached the model. */
const MARK = {
  soul: "PROBE-SOUL-ONE",
  newSoul: "PROBE-SOUL-TWO",
  memory: "PROBE-MEMORY-MARK",
  compact: "PROBE-COMPACT-MARK"
};
/** The inputs, each naming what the fake does with it. */
const SAY = {
  plain: `Reply with exactly: ${REPLY}`,
  tool: "PROBE-TOOL: run the tool, then reply.",
  steer: "PROBE-STEER: and this too.",
  late: "PROBE-LATE: answer slowly.",
  after: "PROBE-AFTER: one more thing.",
  long: "PROBE-LONG: run the long tool.",
  queued: "PROBE-QUEUED: this must never run."
};
/** What the fake answers the late turn and the one after it. */
const ANSWERS = { late: "probe-late", after: "probe-after" };
/** The session's own tool, which `alwaysLoad` must offer without a search. */
const ASK_TOOL = "mcp__harness__ask_user";
/**
 * A conversation id no home holds: what a new container resumes when the
 * conversation's files were never kept.
 */
const UNKNOWN_SESSION = randomUUID();
/** Carries a request's index through the gateway; removed before upstream. */
const PROBE_ID = "x-claude-code-probe-id";

/**
 * Token counts the fake reports, each distinct and none zero. The result line
 * is read "total by construction": a renamed field reads as zero rather than
 * failing, so the only way to see a rename is to know what should come back.
 */
const USAGE = {
  input_tokens: 11,
  output_tokens: 7,
  cache_read_input_tokens: 13,
  cache_creation_input_tokens: 17
};

/**
 * Header values that change with the machine or the run rather than with the
 * CLI. Recorded as `*` so a capture taken on one laptop diffs cleanly against
 * one taken on another.
 */
const VOLATILE_HEADERS = new Set([
  "content-length",
  "host",
  "if-none-match",
  "x-claude-code-prompt-id",
  "x-claude-code-session-id",
  "x-client-request-id",
  "x-stainless-arch",
  "x-stainless-os",
  "x-stainless-runtime",
  "x-stainless-runtime-version",
  "x-stainless-retry-count"
]);

// --- arguments ----------------------------------------------------------------

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const record = flag("--record");
const live = flag("--live");
const keep = flag("--keep");
const spec = args.find((arg) => !arg.startsWith("--"));
const DEBUG = Boolean(process.env.PROBE_DEBUG);

if (record && live) {
  fail(
    "--record takes an offline run: a live run's traffic depends on the account."
  );
}
/** What `--live` reaches AI Gateway with. Read once, and never printed. */
const gatewayLive = live
  ? {
      account: process.env.CLOUDFLARE_ACCOUNT_ID,
      gateway: process.env.AI_GATEWAY ?? "default",
      token: process.env.AI_GATEWAY_TOKEN
    }
  : undefined;
if (gatewayLive && (!gatewayLive.account || !gatewayLive.token))
  fail(
    "--live needs CLOUDFLARE_ACCOUNT_ID and AI_GATEWAY_TOKEN in the environment."
  );
/** The sandbox the probe's routes name, which the gateway's metadata carries. */
const SANDBOX_NAME = "PROBE_SANDBOX/probe";
/** What `forwardToGateway` calls through the `AI` binding. */
const GATEWAY_PREFIX =
  "https://workers-binding.ai/ai-gateway/gateways/default/anthropic/";

/**
 * The gateway pays and nothing here holds a key. The CLI inherits this
 * process's environment, as it inherits the daemon's in a container, so
 * whatever would let it reach Anthropic another way goes, and so does what
 * would let it past the proxy.
 */
for (const name of [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLOUDFLARE_ACCOUNT_ID",
  "AI_GATEWAY",
  "AI_GATEWAY_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "NO_PROXY",
  "no_proxy"
])
  delete process.env[name];
/** The environment of every command the probe runs but the CLI: `npm`, whose install runs the candidate's lifecycle scripts. */
const TOOL_ENV = { ...process.env };

// --- the package under test, from dist/ ---------------------------------------

/**
 * The driver's cards reach core's `/artifacts`, whose other modules import
 * `cloudflare:*` for classes nothing here constructs. Node cannot resolve that
 * scheme, so it resolves to empty classes. A name missing from this stub fails
 * the import loudly, naming the export.
 */
const CLOUDFLARE_STUB =
  "export class RpcTarget {} export class WorkerEntrypoint {} " +
  "export class DurableObject {} export class EmailMessage {} " +
  "export const env = {}; export const exports = {};";
register(
  "data:text/javascript," +
    encodeURIComponent(
      `export async function resolve(specifier, context, next) {
        if (specifier.startsWith("cloudflare:")) {
          return { url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(CLOUDFLARE_STUB)}), shortCircuit: true };
        }
        return next(specifier, context);
      }`
    )
);
const dist = (file) =>
  import(pathToFileURL(path.join(root, "dist", file)).href);
const { egressPlan, sandboxEgress } = await dist("sandbox/egress.js");
const { SESSION_HOST, SESSION_PATHS, COMPACT_INPUT, COMPACT_OPERATION_PREFIX } =
  await dist("sandbox/constants.js");
const { sessionAdapter } = await dist("sandbox/daemon/session-adapter.js");
const { nodeSessionFs, nodeSessionSpawn } = await dist(
  "sandbox/daemon/node.js"
);
const { readSessionEvent } = await dist("sandbox/session/wire.js");
const { claudeCodeDriver } = await dist("claude-code/daemon/index.js");
const { claudeCodeEgress } = await dist("claude-code/egress.js");
const { ANTHROPIC_PLACEHOLDER_HOST, API_KEY_PLACEHOLDER } = await dist(
  "claude-code/placeholder.js"
);
const { parseStream } = await dist("claude-code/events.js");
const { VERIFIED_CLAUDE_CODE_VERSION } = await dist("claude-code/verified.js");

// --- which version ------------------------------------------------------------

const version = resolveVersion(spec ?? "latest");
if (!spec && !record && !live && version === VERIFIED_CLAUDE_CODE_VERSION) {
  console.log(`${PACKAGE}@latest is ${version}, already the verified version.`);
  process.exit(0);
}
console.log(
  `Probing ${PACKAGE}@${version} (verified: ${VERIFIED_CLAUDE_CODE_VERSION}, ` +
    `upstream: ${live ? "AI Gateway" : "a fake Anthropic"}).`
);

const tmp = realpathSync(
  mkdtempSync(path.join(os.tmpdir(), "claude-code-probe-"))
);
const homes = path.join(tmp, "homes");
const work = path.join(tmp, "work");
mkdirSync(work);

const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok, detail });

/** Every request the CLI sent Anthropic's placeholder host, in order. */
const requests = [];
/** Every request outside the hosts the probe stands in for. */
const refused = [];
/** Paths the fake answered 404. */
const unanswered = [];
/** The JSON-RPC methods the session's tools were asked. */
const toolCalls = [];
/** What the CLI wrote and was written, process by process. */
const spawns = [];
/** The fake's late answer, held until the probe lets it finish. */
const late = { streaming: deferred(), release: deferred() };
/**
 * What the fake answers the conversation's next model calls, in order, set by
 * each run; the probe's reply once it runs out. Read off the conversation,
 * it would be wrong: the CLI keeps a steered input as a system message at the
 * end, and merges a later input into an earlier user message.
 */
let script = [];

/** The run being read, whose lines and events the tee records. */
let current;
/** What the session host hands the next run. */
let prelude = {
  version: "v1",
  definition: { soul: MARK.soul, skills: [], mcpServers: [] },
  memory: [
    {
      path: "MEMORY.md",
      content: `- ${MARK.memory}\n`,
      writtenAt: 1,
      writtenBy: "probe"
    }
  ]
};

try {
  const bin = install(version);
  // The CLI inherits this process's environment, as it inherits the daemon's
  // in a container, so it gets what a container's has and nothing of this
  // machine's: an editor's variables change what the CLI sends. The driver's
  // command names `claude`, as the image's PATH resolves it.
  const rule = claudeCodeEgress();
  const plan = egressPlan([rule], SANDBOX_NAME);
  const PATH = `${path.dirname(bin)}${path.delimiter}${process.env.PATH}`;
  for (const name of Object.keys(process.env)) delete process.env[name];
  // The rule's environment is the daemon's in a container, which every turn
  // inherits: where the model is, and the placeholder key.
  Object.assign(process.env, { PATH, TMPDIR: tmp, ...plan.env });

  // The `AI` binding the rule forwards through, as a Worker's would. The CLI's
  // requests overlap, so each carries its index through the egress.
  const ai = {
    async fetch(url, init) {
      // The egress forwards the body as the stream it arrived as, which a
      // Worker sends as it is and Node sends only when told it is half-duplex.
      const request = new Request(url, { ...init, duplex: "half" });
      const id = Number(request.headers.get(PROBE_ID));
      request.headers.delete(PROBE_ID);
      requests[id].gateway = request.url;
      requests[id].upstream = Object.fromEntries(request.headers);
      const endpoint = request.url.startsWith(GATEWAY_PREFIX)
        ? request.url.slice(GATEWAY_PREFIX.length)
        : undefined;
      if (endpoint === undefined)
        return new Response(`not the gateway's anthropic path: ${url}`, {
          status: 400
        });
      if (gatewayLive) {
        const headers = new Headers(request.headers);
        headers.set("cf-aig-authorization", `Bearer ${gatewayLive.token}`);
        return fetch(
          `https://gateway.ai.cloudflare.com/v1/${gatewayLive.account}/${gatewayLive.gateway}/anthropic/${endpoint}`,
          {
            method: request.method,
            headers,
            body: request.body,
            duplex: "half"
          }
        );
      }
      const upstream = new Request(`https://${HOST}/${endpoint}`, request);
      const answer = await fake(upstream, requests[id]);
      if (answer.status === 404) unanswered.push(pathOf(upstream.url));
      return answer;
    }
  };
  const egress = (request) =>
    sandboxEgress(request, [...plan.http, ...plan.https], { AI: ai }, [rule]);

  const proxy = await listen(egress);
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;

  const adapter = sessionAdapter({
    driver: claudeCodeDriver({
      id: "probe",
      env: {
        HTTP_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        // HTTPS too, though nothing should use it: a client that does reaches
        // the proxy's `CONNECT` refusal and the report, not the network.
        HTTPS_PROXY: proxyUrl,
        https_proxy: proxyUrl,
        TMPDIR: tmp
      }
    }),
    spawn: tee(nodeSessionSpawn({ prefix: [], cwd: work })),
    fs: nodeSessionFs,
    fetch: sessionHost,
    homes,
    syncIntervalMs: 1_000
  });

  const kept = [];
  const session = await open(adapter, "probe-session", [], kept);
  const runs = {};

  runs.plain = await run(session, "plain", SAY.plain);
  checkRun("plain run", runs.plain);
  const conversation = initOf(runs.plain)?.session_id;
  const first = modelCalls(runs.plain);
  check(
    "the session's own tools are offered without a search, the soul and memory are sent",
    first.length > 0 &&
      first.every(
        (r) =>
          toolNames(r).includes(ASK_TOOL) &&
          carries(r, MARK.soul) &&
          carries(r, MARK.memory)
      ),
    `${first.length} model calls; tools: ${
      first[0]
        ? toolNames(first[0])
            .filter((t) => t.startsWith("mcp__"))
            .join(", ") || "none from MCP"
        : "-"
    }`
  );

  if (!live) {
    runs.steered = await run(
      session,
      "steered",
      SAY.tool,
      async (turn) => {
        await turn.said((line) => line.type === "assistant" && usesTool(line));
        turn.steered = await session.steer(SAY.steer);
      },
      [{ tool: "for i in 1 2 3; do sleep 1; done" }]
    );
    checkRun("steered run", runs.steered, 2);
    check(
      "an input sent while a tool runs is folded into the turn",
      runs.steered.steered === true &&
        results(runs.steered).length === 1 &&
        modelCalls(runs.steered).some((r) => carries(r, SAY.steer)) &&
        settledLines(runs.steered, 2),
      describeRun(runs.steered)
    );

    runs.late = await run(
      session,
      "late",
      SAY.late,
      async (turn) => {
        await within(
          late.streaming.promise,
          "late: the fake was never asked for the late answer"
        );
        turn.steered = await session.steer(SAY.after);
        await turn.said(
          (line) =>
            line.type === "command_lifecycle" && line.state === "queued",
          2
        );
        late.release.resolve();
      },
      [{ late: true }, { text: ANSWERS.after }]
    );
    check(
      "an input sent while the answer streams runs as a turn of its own, and the run waits for it",
      runs.late.steered === true &&
        results(runs.late).length === 2 &&
        runs.late.outcome?.status === "done" &&
        runs.late.outcome.text === ANSWERS.after &&
        texts(runs.late).includes(ANSWERS.late) &&
        settledLines(runs.late, 2),
      describeRun(runs.late)
    );

    const exitsBefore = exits().length;
    runs.interrupted = await run(
      session,
      "interrupted",
      SAY.long,
      async (turn) => {
        await turn.said((line) => line.type === "assistant" && usesTool(line));
        turn.steered = await session.steer(SAY.queued);
        await turn.said(
          (line) =>
            line.type === "command_lifecycle" && line.state === "queued",
          2
        );
        turn.abort();
      },
      // Not a standalone `sleep`, which the CLI refuses as a tool error
      // before it runs, and the abort would then land on the answer.
      [{ tool: "for i in $(seq 60); do sleep 1; done" }]
    );
    // Long enough for a queued line the interrupt left to start a turn.
    await sleep(3_000);
    const states = lineStates(runs.interrupted);
    check(
      "an abort ends the turn and cancels the input queued behind it, and the CLI lives",
      runs.interrupted.outcome?.status === "unanswered" &&
        runs.interrupted.outcome.reason === "aborted" &&
        results(runs.interrupted).at(-1)?.terminal_reason === "aborted_tools" &&
        states.length === 2 &&
        states.every((state) => state === "cancelled") &&
        !requests.some((r) => carries(r, SAY.queued)) &&
        exits().length === exitsBefore,
      describeRun(runs.interrupted)
    );
  }

  prelude = {
    version: "v2",
    definition: { soul: MARK.newSoul, skills: [], mcpServers: [] },
    memory: null,
    compactInstructions: MARK.compact
  };
  runs.resumed = await run(session, "resumed", SAY.plain);
  checkRun("run on a new Definition version", runs.resumed);
  const resumedArgv = spawns.at(-1)?.argv ?? [];
  const calls = modelCalls(runs.resumed);
  check(
    "a new Definition version respawns the CLI on its conversation, sending the new soul",
    spawns.length === 2 &&
      resumedArgv[resumedArgv.indexOf("--resume") + 1] === conversation &&
      initOf(runs.resumed)?.session_id === conversation &&
      calls.length > 0 &&
      calls.every(
        (r) =>
          systemOf(r).includes(MARK.newSoul) && !systemOf(r).includes(MARK.soul)
      ),
    `spawns: ${spawns.length}; ${conversation} → ${initOf(runs.resumed)?.session_id}`
  );

  if (!live) {
    runs.compacted = await run(session, "compacted", COMPACT_INPUT);
    check(
      "/compact runs on the same process, with the instructions the PreCompact hook prints",
      runs.compacted.outcome?.status === "done" &&
        spawns.length === 2 &&
        settledLines(runs.compacted, 1) &&
        requestsOf(runs.compacted).some((r) => carries(r, MARK.compact)),
      describeRun(runs.compacted)
    );
  }

  // A new container: a disk with nothing on it, and what the adapter kept.
  await session.close();
  rmSync(homes, { recursive: true, force: true });
  const restored = await open(adapter, "probe-session", [...kept], kept);
  runs.restored = await run(restored, "restored", SAY.plain);
  checkRun("run in a new container", runs.restored);
  check(
    "a new container restores the conversation and resumes it",
    initOf(runs.restored)?.session_id === conversation,
    `${conversation} → ${initOf(runs.restored)?.session_id}`
  );
  await restored.close();

  // Last, and the count is taken before it: this one must make no model call,
  // and a request made after it could only be its own.
  const callsBefore = requests.length;
  const missing = await open(
    adapter,
    "probe-missing",
    [{ kind: "state", values: { conversation: UNKNOWN_SESSION } }],
    []
  );
  runs.unresumable = await run(missing, "unresumable", SAY.plain);
  await missing.close();
  proxy.close();

  /**
   * A conversation that is not there. This has to stay cheap and legible,
   * because it is what a new container meets when the files were never kept: a
   * run that ends naming the reason, no model call, nothing spent. A version
   * that started a fresh conversation instead would silently do unrelated work
   * under "continue this", which is why this is a check and not a note.
   */
  const refusal = results(runs.unresumable)[0];
  check(
    "a resume with nothing to resume ends the run, saying why",
    runs.unresumable.outcome?.status === "unanswered" &&
      refusal?.is_error === true &&
      (refusal.errors?.length ?? 0) > 0,
    JSON.stringify({
      outcome: runs.unresumable.outcome,
      errors: refusal?.errors
    })
  );
  /**
   * **No model call**, rather than no request at all: the client still makes its
   * own startup requests before it looks for the conversation.
   */
  const afterRefusal = requests.slice(callsBefore);
  check(
    "and makes no model call doing it",
    afterRefusal.every((r) => !r.path.startsWith("/v1/messages")),
    afterRefusal.map((r) => `${r.method} ${r.path}`).join(", ") ||
      "no request at all"
  );

  // Every intercepted request, not the ones that got through: a request the
  // egress refused never reaches upstream, and would otherwise go unseen.
  const modelRequests = requests.filter((r) =>
    r.path.startsWith("/v1/messages")
  );
  const notForwarded = requests.filter((r) => !r.gateway);
  if (notForwarded.length > 0)
    console.log(
      `  not forwarded, and the CLI carried on: ${[
        ...new Set(
          notForwarded.map((r) => `${r.method} ${r.path.split("?")[0]}`)
        )
      ].join(", ")}`
    );
  check(
    "every model call reached AI Gateway at Anthropic's path",
    modelRequests.length > 0 &&
      modelRequests.every(
        (r) => r.gateway === `${GATEWAY_PREFIX}${r.path.slice(1)}`
      ),
    `${requests.filter((r) => r.gateway).length} of ${requests.length} forwarded`
  );
  check(
    "no request left with a key: neither the placeholder, an x-api-key nor an authorization",
    requests.every(
      (r) =>
        !r.upstream ||
        (!Object.values(r.upstream).some((v) =>
          v.includes(API_KEY_PLACEHOLDER)
        ) &&
          !("x-api-key" in r.upstream) &&
          !("authorization" in r.upstream))
    )
  );
  check(
    "each forwarded request names its session to the gateway",
    requests.every(
      (r) =>
        !r.upstream ||
        r.upstream["cf-aig-metadata"] ===
          JSON.stringify({ sandbox: SANDBOX_NAME })
    )
  );

  const capture = {
    version,
    // What the fake answered, so a spec reading the runs knows what to expect.
    fake: { reply: REPLY, answers: ANSWERS, usage: USAGE },
    requests: requests.map(({ method, path, headers }) => ({
      method,
      path,
      headers: normalizeHeaders(headers)
    })),
    runs: Object.fromEntries(
      Object.entries(runs).map(([name, r]) => [name, normalizeLines(r.lines)])
    )
  };

  report(capture);

  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) {
    console.log(`\n✗ ${version} failed ${failed.length} check(s).`);
    process.exitCode = 1;
  } else if (record) {
    writeFileSync(CAPTURE, `${JSON.stringify(capture, null, 2)}\n`);
    writeFileSync(
      VERIFIED,
      readFileSync(VERIFIED, "utf8").replace(
        /VERIFIED_CLAUDE_CODE_VERSION = "[^"]*"/,
        `VERIFIED_CLAUDE_CODE_VERSION = "${version}"`
      )
    );
    console.log(
      `\n✓ ${version} passes, and is now the verified version. Commit ` +
        `${path.relative(root, CAPTURE)} and ${path.relative(root, VERIFIED)}, ` +
        "then run `npm test`: the specs read the new capture. A deployment's " +
        "image pin moves to it next."
    );
  } else {
    console.log(
      `\n✓ ${version} passes. \`--record\` makes it the verified version.`
    );
  }
} catch (err) {
  console.error(`probe-claude-code: ${err instanceof Error ? err.stack : err}`);
  process.exitCode = 1;
} finally {
  for (const spawned of spawns) spawned.handle.kill(true);
  if (keep) console.log(`Kept ${tmp}.`);
  else rmSync(tmp, { recursive: true, force: true });
  // A CLI's own children, or the proxy's sockets, must not hold the probe open.
  setTimeout(() => process.exit(), 1_000).unref();
}

// --- the session --------------------------------------------------------------

/** An adapter session, as the daemon opens one, keeping what it persists in `kept`. */
function open(adapter, id, restore, kept) {
  return adapter.open({
    session: id,
    settings: {},
    restore,
    emit: (event) => current?.events.push(event),
    persist: (entries) => kept.push(...entries),
    log: (level, message) => current?.logs.push(`${level}: ${message}`)
  });
}

/**
 * One run, as the daemon runs an operation. `during` acts on it while it is
 * open: `said` waits for the CLI to say something, `abort` stops the run.
 * `answers` are what the fake answers its model calls.
 */
async function run(session, label, input, during, answers = []) {
  const controller = new AbortController();
  script = [...answers];
  const turn = {
    label,
    lines: [],
    events: [],
    logs: [],
    requestsFrom: requests.length,
    waiters: [],
    abort: () => controller.abort(),
    said(match, count = 1) {
      return within(
        new Promise((resolve) => {
          const waiter = { match, count, resolve };
          turn.waiters.push(waiter);
          seen(turn, waiter);
        }),
        `${label}: the CLI never said what the probe waited for`
      );
    }
  };
  current = turn;
  const outcome = session.run({
    // The session's own compaction is known by its operation id, not its text.
    operationId:
      input === COMPACT_INPUT
        ? `${COMPACT_OPERATION_PREFIX}${label}`
        : `probe:${label}`,
    input,
    signal: controller.signal
  });
  try {
    if (during) await during(turn);
    turn.outcome = await within(
      outcome,
      `${label}: no outcome`,
      RUN_TIMEOUT_MS
    );
  } catch (err) {
    turn.outcome = { status: "probe-error", reason: String(err) };
    controller.abort();
  }
  turn.requestsTo = requests.length;
  console.log(`  ${label}: ${JSON.stringify(turn.outcome)}`);
  return turn;
}

/** Resolve the waiters `turn`'s lines now satisfy. */
function seen(turn, only) {
  for (const waiter of only ? [only] : turn.waiters) {
    const n = turn.lines.filter((line) => {
      try {
        return waiter.match(JSON.parse(line));
      } catch {
        return false;
      }
    }).length;
    if (n >= waiter.count) waiter.resolve();
  }
}

/** The spawn, with what crosses the process's stdin and stdout recorded. */
function tee(spawn) {
  return (command, on) => {
    const spawned = { argv: [...command.argv], written: [], exit: undefined };
    spawns.push(spawned);
    const handle = spawn(command, {
      line(text) {
        if (current) {
          current.lines.push(text);
          seen(current);
        }
        on.line(text);
      },
      exit(code, stderr) {
        spawned.exit = { code, stderr };
        on.exit(code, stderr);
      }
    });
    spawned.handle = handle;
    return {
      write(line) {
        spawned.written.push(line);
        handle.write(line);
      },
      kill(force) {
        handle.kill(force);
      }
    };
  };
}

function exits() {
  return spawns.filter((s) => s.exit);
}

/** The session host, as the sandbox serves it to the daemon. */
async function sessionHost(url, init) {
  const request = new Request(url, init);
  const { pathname } = new URL(request.url);
  if (pathname === SESSION_PATHS.prelude && request.method === "GET")
    return Response.json(prelude);
  if (pathname === SESSION_PATHS.memory && request.method === "POST") {
    const { writes } = await request.json();
    return Response.json(
      writes.map((w) => ({
        path: w.path,
        applied: true,
        writtenAt: w.writtenAt
      }))
    );
  }
  return new Response(`nothing at ${pathname}`, { status: 404 });
}

// --- reading a run ------------------------------------------------------------

function parsedLines(turn) {
  return turn.lines.flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

/** A run's first `system`/`init` line. */
function initOf(turn) {
  return parsedLines(turn).find(
    (line) => line.type === "system" && line.subtype === "init"
  );
}

function results(turn) {
  return parsedLines(turn).filter((line) => line.type === "result");
}

function usesTool(line) {
  return (line.message?.content ?? []).some(
    (block) => block.type === "tool_use"
  );
}

/** Each line the adapter wrote, by its last reported state. */
function lineStates(turn) {
  const states = new Map();
  for (const line of parsedLines(turn))
    if (line.type === "command_lifecycle")
      states.set(line.command_uuid, line.state);
  return [...states.values()];
}

/** Whether `n` lines were written, and every one finished. */
function settledLines(turn, n) {
  const states = lineStates(turn);
  return (
    states.length === n &&
    states.every((state) => state === "completed" || state === "cancelled")
  );
}

/** What the run told the person on its way. */
function texts(turn) {
  return turn.events
    .map((event) =>
      event.type === "raw" ? readSessionEvent(event.value) : undefined
    )
    .filter((said) => said?.kind === "text")
    .map((said) => said.text);
}

function requestsOf(turn) {
  return requests.slice(turn.requestsFrom, turn.requestsTo);
}

/** The run's calls to the model in the main conversation: the ones that carry a soul. */
function modelCalls(turn) {
  return requestsOf(turn).filter(
    (r) =>
      r.path.startsWith("/v1/messages") &&
      r.body?.stream === true &&
      (carries(r, MARK.soul) || carries(r, MARK.newSoul))
  );
}

function carries(request, text) {
  return request.text?.includes(text) ?? false;
}

function systemOf(request) {
  return JSON.stringify(request.body?.system ?? "");
}

function toolNames(request) {
  return (request.body?.tools ?? []).map((tool) => tool.name);
}

function describeRun(turn) {
  return JSON.stringify({
    outcome: turn.outcome,
    steered: turn.steered,
    results: results(turn).map((r) => r.subtype),
    lines: lineStates(turn),
    texts: texts(turn),
    logs: turn.logs
  });
}

/** A run that answered with the fake's reply, having written `lines` lines. */
function checkRun(label, turn, lines = 1) {
  const parsed = parseStream(`${turn.lines.join("\n")}\n`);
  check(
    `${label}: every line parses`,
    parsed.skipped === 0,
    parsed.sample ? `first unrecognised: ${parsed.sample}` : ""
  );
  check(
    `${label}: answered, every line it wrote finished`,
    turn.outcome?.status === "done" && settledLines(turn, lines),
    describeRun(turn)
  );
  if (live) return;
  const result = parsed.events.findLast((e) => e.kind === "result")?.result;
  check(
    `${label}: the reply is the fake's`,
    turn.outcome?.text === REPLY && result?.text === REPLY,
    JSON.stringify(turn.outcome)
  );
  // Summed over the run's model calls, each of which the fake counts the same.
  const calls = result?.numTurns ?? 0;
  const usage = {
    input: USAGE.input_tokens * calls,
    output: USAGE.output_tokens * calls,
    cacheRead: USAGE.cache_read_input_tokens * calls,
    cacheWrite: USAGE.cache_creation_input_tokens * calls
  };
  check(
    `${label}: usage, turns, duration and cost are read`,
    Boolean(result) &&
      JSON.stringify(result.usage) === JSON.stringify(usage) &&
      result.numTurns > 0 &&
      result.durationMs > 0 &&
      result.costUsd > 0,
    JSON.stringify({
      usage: result?.usage,
      turns: result?.numTurns,
      ms: result?.durationMs,
      cost: result?.costUsd
    })
  );
}

// --- steps --------------------------------------------------------------------

function resolveVersion(tagOrVersion) {
  const out = execFileSync(
    "npm",
    ["view", `${PACKAGE}@${tagOrVersion}`, "version", "--json"],
    { encoding: "utf8", env: TOOL_ENV }
  ).trim();
  if (!out)
    throw new Error(`${PACKAGE}@${tagOrVersion} names no published version.`);
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed.at(-1) : parsed;
}

/**
 * The CLI, in a directory of its own. The machine's `claude` is not touched.
 *
 * The package's `postinstall` is what puts the native binary behind `claude`,
 * which is published as a placeholder that exits 1, so the script is approved
 * by name. A `--prefix` install refuses `--allow-scripts` and reads the approval
 * from the prefix's own `package.json`; without it npm warns or blocks,
 * depending on the release.
 */
function install(target) {
  const prefix = path.join(tmp, "cli");
  mkdirSync(prefix);
  writeFileSync(
    path.join(prefix, "package.json"),
    JSON.stringify({ allowScripts: { [PACKAGE]: true } })
  );
  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      prefix,
      "--no-save",
      "--no-package-lock",
      "--no-fund",
      "--no-audit",
      "--loglevel=error",
      `${PACKAGE}@${target}`
    ],
    { stdio: ["ignore", "ignore", "inherit"], env: TOOL_ENV }
  );
  const bin = path.join(prefix, "node_modules/.bin/claude");
  const reported = execFileSync(bin, ["--version"], {
    encoding: "utf8",
    env: TOOL_ENV
  });
  if (!reported.startsWith(target)) {
    throw new Error(`installed ${target}, but it reports ${reported.trim()}.`);
  }
  return bin;
}

/**
 * The platform's interception, as a proxy. The CLI sends the placeholder
 * hosts' requests here in absolute form, plain HTTP as in the container:
 * Anthropic's to the egress, the session's tools to {@link tools}. Anything
 * else, a `CONNECT` included, is refused and named in the report, so the probe
 * never reaches a host it does not know about.
 */
function listen(egress) {
  const proxy = http.createServer(async (req, res) => {
    const url = URL.canParse(req.url) ? new URL(req.url) : undefined;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (url?.host === SESSION_HOST && url.pathname === SESSION_PATHS.tools) {
      const answer = tools(req.method, body);
      res.writeHead(answer.status, answer.headers);
      res.end(answer.body);
      return;
    }
    if (url?.host !== ANTHROPIC_PLACEHOLDER_HOST) {
      refused.push(`${req.method} ${req.url}`);
      res.writeHead(403);
      res.end();
      return;
    }
    const path = `${url.pathname}${url.search}`;
    // `proxy-connection` is this proxy's framing, which the container's
    // interception never sees.
    const { "proxy-connection": _, ...sent } = req.headers;
    const entry = { method: req.method, path, headers: sent };
    if (path.startsWith("/v1/messages") && body.length > 0) {
      entry.text = body.toString("utf8");
      try {
        entry.body = JSON.parse(entry.text);
      } catch {
        // Not JSON: the fake's 404 names it.
      }
    }
    const id = requests.push(entry) - 1;
    const headers = new Headers({ [PROBE_ID]: String(id) });
    for (const [name, value] of Object.entries(req.headers)) {
      if (
        ["connection", "proxy-connection", "host", "content-length"].includes(
          name
        )
      )
        continue;
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    try {
      const response = await egress(
        new Request(url, {
          method: req.method,
          headers,
          ...(body.length > 0 ? { body } : {})
        })
      );
      const out = {};
      response.headers.forEach((value, name) => {
        // Node's fetch has already decoded the body and framed it itself.
        if (
          ![
            "content-encoding",
            "content-length",
            "transfer-encoding",
            "connection"
          ].includes(name)
        ) {
          out[name] = value;
        }
      });
      res.writeHead(response.status, out);
      if (response.body)
        for await (const chunk of response.body) res.write(chunk);
      res.end();
    } catch (err) {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(`probe: the egress threw: ${err}`);
    }
  });
  proxy.on("connect", (req, socket) => {
    refused.push(`CONNECT ${req.url}`);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  return new Promise((resolve) =>
    proxy.listen(0, "127.0.0.1", () => resolve(proxy))
  );
}

/**
 * The session's own tools, as just enough of an MCP server over streamable
 * HTTP for a client to list them: core's tool server answers here in a
 * sandbox, and what matters to the probe is that the CLI offers them at once.
 */
function tools(method, body) {
  const json = (value) => ({
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(value)
  });
  if (method !== "POST") return { status: 405, headers: {}, body: "" };
  let message;
  try {
    message = JSON.parse(body.toString("utf8"));
  } catch {
    return { status: 400, headers: {}, body: "" };
  }
  toolCalls.push(message.method);
  if (message.id === undefined) return { status: 202, headers: {}, body: "" };
  if (message.method === "initialize")
    return json({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "harness", version: "probe" }
      }
    });
  if (message.method === "tools/list")
    return json({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        tools: [
          {
            name: "ask_user",
            description: "Ask the person a question and wait for the answer.",
            inputSchema: {
              type: "object",
              properties: { question: { type: "string" } },
              required: ["question"]
            }
          }
        ]
      }
    });
  return json({
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: `the probe serves no ${message.method}` }
  });
}

// --- the fake Anthropic -----------------------------------------------------------

/**
 * Just enough of the API for the probe's turns, and a 404 naming the rest. A
 * model call in the main conversation, the one that carries the soul, takes
 * the next answer of the run's {@link script}.
 */
async function fake(request, entry) {
  const url = pathOf(request.url);
  if (request.method === "HEAD") return new Response(null, { status: 200 });
  if (url === "/v1/messages/count_tokens") {
    return Response.json({ input_tokens: USAGE.input_tokens });
  }
  if (url === "/v1/messages" && request.method === "POST") {
    const body = entry.body ?? (await request.json());
    const message = {
      id: "msg_probe",
      type: "message",
      role: "assistant",
      model: body.model,
      stop_sequence: null
    };
    if (!body.stream) {
      return Response.json(
        {
          ...message,
          content: [{ type: "text", text: REPLY }],
          stop_reason: "end_turn",
          usage: USAGE
        },
        { headers: { "request-id": "req_probe" } }
      );
    }
    const main = carries(entry, MARK.soul) || carries(entry, MARK.newSoul);
    const next = main ? script.shift() : undefined;
    if (DEBUG)
      console.error(
        `fake: ${main ? "main" : "other"} call, ${JSON.stringify(next)}`
      );
    if (next?.tool)
      return stream(message, {
        start: { type: "tool_use", id: "toolu_probe", name: "Bash", input: {} },
        delta: {
          type: "input_json_delta",
          partial_json: JSON.stringify({
            command: next.tool,
            description: "probe"
          })
        },
        stop: "tool_use"
      });
    const reply = (text, hold) =>
      stream(message, {
        start: { type: "text", text: "" },
        delta: { type: "text_delta", text },
        stop: "end_turn",
        hold
      });
    if (next?.late) {
      late.streaming.resolve();
      return reply(ANSWERS.late, late.release.promise);
    }
    return reply(next?.text ?? REPLY);
  }
  return Response.json(
    {
      type: "error",
      error: { type: "not_found_error", message: "not in the probe's fake API" }
    },
    { status: 404 }
  );
}

/** One content block as a message stream, held before the block ends when `hold` is given. */
function stream(message, { start, delta, stop, hold }) {
  const event = (type, data) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const head =
    event("message_start", {
      message: {
        ...message,
        content: [],
        stop_reason: null,
        usage: { ...USAGE, output_tokens: 1 }
      }
    }) +
    event("content_block_start", { index: 0, content_block: start }) +
    event("content_block_delta", { index: 0, delta });
  const tail =
    event("content_block_stop", { index: 0 }) +
    event("message_delta", {
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: USAGE.output_tokens }
    }) +
    event("message_stop", {});
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(head));
        if (hold) await hold;
        controller.enqueue(encoder.encode(tail));
        controller.close();
      }
    }),
    {
      headers: {
        "content-type": "text/event-stream",
        "request-id": "req_probe"
      }
    }
  );
}

// --- the capture and the report ----------------------------------------------------

function pathOf(url) {
  return new URL(url, `https://${HOST}`).pathname;
}

/** Stable across machines and runs: see {@link VOLATILE_HEADERS}. */
function normalizeHeaders(headers) {
  const out = {};
  for (const name of Object.keys(headers).sort()) {
    const value = Array.isArray(headers[name])
      ? headers[name].join(", ")
      : headers[name];
    out[name] = VOLATILE_HEADERS.has(name) ? "*" : value;
  }
  return out;
}

/**
 * The run's lines, with this machine's temporary paths taken out, in the
 * spelling the CLI names a project directory with too: every character but a
 * letter or a digit turned to `-`.
 */
function normalizeLines(lines) {
  const projectSpelling = tmp.replace(/[^A-Za-z0-9]/g, "-");
  return lines.map((line) =>
    line.split(tmp).join("/probe").split(projectSpelling).join("-probe")
  );
}

/**
 * What a capture says, for comparing two: each endpoint's header values, every
 * value seen across its calls, and each kind of line's fields. The CLI's own
 * version is taken out of the values, so a bump alone is not a difference.
 */
function shape(capture) {
  const requests = new Map();
  for (const request of capture.requests) {
    const key = `${request.method} ${request.path}`;
    const headers = requests.get(key) ?? new Map();
    for (const [name, value] of Object.entries(request.headers)) {
      const values = name === "anthropic-beta" ? value.split(",") : [value];
      const seen = headers.get(name) ?? new Set();
      for (const v of values)
        seen.add(v.split(capture.version).join("<version>"));
      headers.set(name, seen);
    }
    requests.set(key, headers);
  }
  const lines = new Map();
  for (const line of Object.values(capture.runs).flat()) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const kind = event.subtype ? `${event.type}/${event.subtype}` : event.type;
    const keys = new Set([...(lines.get(kind) ?? []), ...Object.keys(event)]);
    lines.set(kind, keys);
  }
  return { requests, lines };
}

function report(capture) {
  console.log("\nChecks:");
  for (const c of checks) {
    console.log(
      `  ${c.ok ? "✓" : "✗"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`
    );
  }
  if (refused.length > 0) {
    console.log(
      `\nRefused, outside the hosts the probe stands in for: ${[...new Set(refused)].join(", ")}`
    );
  }
  if (unanswered.length > 0) {
    console.log(
      `\nAnswered 404 by the fake: ${[...new Set(unanswered)].join(", ")}`
    );
  }
  console.log(
    `\nThe session's tools were asked: ${[...new Set(toolCalls)].join(", ") || "nothing"}`
  );

  if (!existsSync(CAPTURE)) {
    console.log("\nNo recorded capture to compare with.");
    return;
  }
  const before = JSON.parse(readFileSync(CAPTURE, "utf8"));
  const was = shape(before);
  const now = shape(capture);
  const changes = [];

  for (const key of new Set([...was.requests.keys(), ...now.requests.keys()])) {
    const a = was.requests.get(key);
    const b = now.requests.get(key);
    if (!a) changes.push(`+ request ${key}`);
    else if (!b) changes.push(`- request ${key}`);
    else {
      for (const name of new Set([...a.keys(), ...b.keys()])) {
        const x = a.get(name);
        const y = b.get(name);
        if (!x) changes.push(`+ ${key} header ${name}: ${[...y].join(", ")}`);
        else if (!y) changes.push(`- ${key} header ${name}`);
        else {
          for (const v of y)
            if (!x.has(v)) changes.push(`+ ${key} ${name} ${v}`);
          for (const v of x)
            if (!y.has(v)) changes.push(`- ${key} ${name} ${v}`);
        }
      }
    }
  }
  for (const kind of new Set([...was.lines.keys(), ...now.lines.keys()])) {
    const a = was.lines.get(kind);
    const b = now.lines.get(kind);
    if (!a) changes.push(`+ line ${kind}`);
    else if (!b) changes.push(`- line ${kind}`);
    else {
      for (const key of b)
        if (!a.has(key)) changes.push(`+ ${kind} field ${key}`);
      for (const key of a)
        if (!b.has(key)) changes.push(`- ${kind} field ${key}`);
    }
  }

  console.log(`\nAgainst the capture of ${before.version}:`);
  console.log(
    changes.length === 0
      ? "  no difference"
      : changes.map((c) => `  ${c}`).join("\n")
  );
}

// --- small things ----------------------------------------------------------------

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

/** `promise`, or a rejection naming `what` after `ms`. */
function within(promise, what, ms = SAY_TIMEOUT_MS) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(what)), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

function fail(message) {
  console.error(`probe-claude-code: ${message}`);
  process.exit(1);
}
