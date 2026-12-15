#!/usr/bin/env node
/**
 * Does a Codex version work with this package's session driver and egress
 * rule? The check a version bump needs, run without a container.
 *
 *   npm run probe:codex                   the registry's `latest`
 *   npm run probe:codex -- <version>      a version, or any dist-tag
 *   npm run probe:codex -- --record       and make it the verified one
 *   npm run probe:codex -- --live         AI Gateway, not a fake Responses API
 *   npm run probe:codex -- --keep         keep the temporary directory
 *
 * It stands in for the sandbox. Codex is installed into a temporary directory
 * and run by the real session adapter and Codex driver, as an image's daemon
 * runs it: one long-lived `codex app-server` per session, with the run's
 * Definition rendered into the session's home. The prelude and memory come
 * from a stand-in for the session host. Codex's traffic goes to the
 * placeholder hosts over plain HTTP, through a local proxy standing in for the
 * platform's interception: the model's through the real `sandboxEgress` and
 * `codexEgress` to an `AI` binding, which is a fake Responses API, or with
 * `--live` AI Gateway's REST endpoint for the gateway `AI_GATEWAY` (default
 * `default`) on `CLOUDFLARE_ACCOUNT_ID`, authorized by `AI_GATEWAY_TOKEN`, on
 * the model `CODEX_MODEL`; and
 * the session's own tools to a minimal MCP server.
 *
 * Offline, one session runs: a plain run; an input steered in while a tool
 * runs; one sent while the answer streams; an abort with an input folded into
 * the turn; a message and a question through Codex's own tools, the question
 * the run's ask; a request to remember, whose note syncs; an agent the root starts
 * and leaves working, then gives more work in the next run, and one it starts
 * before an abort; a new Definition version, which respawns Codex and compacts
 * so the new soul applies; `/compact`; and `/compact` sent while a tool runs,
 * which Codex would compact at once, interrupting the turn, were it not held
 * until the turn ends. Then the session opens again on an empty disk from what
 * the adapter kept, as in a new container, and resumes; and a session whose
 * conversation is gone starts a new one, saying so. `--live` runs the plain
 * run, the new version, the new container and the missing conversation: the
 * rest is scripted by the fake.
 *
 * A failed check exits 1. What differs from the recorded capture is reported
 * and is not a failure: it is what a reviewer reads before taking the bump.
 * `--record` writes the capture and the verified version, and only a passing,
 * offline run may: a live run's traffic depends on the account it ran on.
 *
 * What this cannot see is the container itself: the agent user, the
 * platform's interception of the placeholder hosts, the daemon's own `fetch`
 * to the session host. AGENTS.md's "Updating Codex" says what covers those.
 *
 * Needs `npm` on the PATH, and reads `dist/`, so the npm script builds first.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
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
const CAPTURE = path.join(root, "test/fixtures/codex-probe-capture.json");
const VERIFIED = path.join(root, "src/codex/verified.ts");
const PACKAGE = "@openai/codex";
const REPLY = "probe-ok";
const RUN_TIMEOUT_MS = 120_000;
/** How long the probe waits for something Codex is expected to say. */
const SAY_TIMEOUT_MS = 60_000;
/** How long Codex's memory work is given to start before it is taken not to. */
const MEMORY_WAIT_MS = 10_000;

/** Text that, found in a request, says what reached the model. */
const MARK = {
  soul: "PROBE-SOUL-ONE",
  newSoul: "PROBE-SOUL-TWO",
  memory: "PROBE-MEMORY-MARK",
  compact: "PROBE-COMPACT-MARK",
  skill: "PROBE-SKILL-MARK",
  instructions: "PROBE-INSTRUCTIONS-MARK",
  summary: "PROBE-SUMMARY",
  task: "PROBE-AGENT-TASK",
  message: "PROBE-MESSAGE",
  question: "PROBE-QUESTION-MARK"
};
/** The inputs, each naming what the fake does with it. */
const SAY = {
  plain: `Reply with exactly: ${REPLY}`,
  tool: "PROBE-TOOL: run the tool, then reply.",
  steer: "PROBE-STEER: and this too.",
  late: "PROBE-LATE: answer slowly.",
  after: "PROBE-AFTER: one more thing.",
  long: "PROBE-LONG: run the long tool.",
  folded: "PROBE-FOLDED: folded into the turn the abort stops.",
  remember: "PROBE-REMEMBER: remember that I take my tea black.",
  message: "PROBE-MESSAGE-ME: tell me something on the way.",
  question: "PROBE-QUESTION: ask me which branch.",
  helper: "PROBE-HELPER: start an agent and answer at once.",
  followup: "PROBE-FOLLOWUP: give the agent more work.",
  helperAbort: "PROBE-HELPER-ABORT: start an agent, then run the long tool."
};
/** What the fake answers the late turn and the one after it. */
const ANSWERS = { late: "probe-late", after: "probe-after" };
/**
 * The summary Codex injects, in the format its consolidation validates: a
 * first line of `v1`.
 */
const SUMMARY = [
  "v1",
  "## User Profile",
  "",
  `- ${MARK.memory}`,
  "",
  "## User preferences",
  "",
  "- none recorded",
  "",
  "## General Tips",
  "",
  "- none recorded",
  "",
  "## What's in Memory",
  "",
  "### Older Memory Topics",
  ""
].join("\n");
/** The note the remember run writes, under Codex's memory folder. */
const NOTE = "extensions/ad_hoc/notes/probe-tea.md";
/** The skill the Definition carries. */
const SKILL = "probe-skill";
/**
 * A conversation id no home holds: what a new container resumes when the
 * conversation's files were never kept.
 */
const UNKNOWN_THREAD = randomUUID();
/** Carries a request's index through the gateway; removed before upstream. */
const PROBE_ID = "x-codex-probe-id";
/** What Codex says on stderr of a configuration key it does not know. */
const IGNORED_KEY = /unrecognized configuration|is ignoring/i;
/** The app-server's line for an agent the root started. */
const AGENT_ITEMS = new Set(["subAgentActivity", "collabAgentToolCall"]);

/**
 * Header values that change with the machine or the run rather than with
 * Codex. Recorded as `*` so a capture taken on one laptop diffs cleanly
 * against one taken on another.
 */
const VOLATILE_HEADERS = new Set([
  "content-length",
  "host",
  "session-id",
  "thread-id",
  "user-agent",
  "x-client-request-id",
  "x-codex-parent-thread-id",
  "x-codex-turn-metadata",
  "x-codex-window-id"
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
      token: process.env.AI_GATEWAY_TOKEN,
      model: process.env.CODEX_MODEL
    }
  : undefined;
if (
  gatewayLive &&
  (!gatewayLive.account || !gatewayLive.token || !gatewayLive.model)
)
  fail(
    "--live needs CLOUDFLARE_ACCOUNT_ID, AI_GATEWAY_TOKEN and CODEX_MODEL in the " +
      "environment: a model the gateway serves, as a deployment names one."
  );
/** The sandbox the probe's routes name, which the gateway's metadata carries. */
const SANDBOX_NAME = "PROBE_SANDBOX/probe";
/** What `forwardToGateway` calls through the `AI` binding. */
const GATEWAY_PREFIX =
  "https://workers-binding.ai/ai-gateway/gateways/default/openai/";

/**
 * The gateway pays and nothing here holds a key. Codex inherits
 * this process's environment, as it inherits the daemon's in a container, so
 * whatever would let it reach OpenAI another way goes, and so does what would
 * let it past the proxy.
 */
for (const name of [
  "CLOUDFLARE_ACCOUNT_ID",
  "AI_GATEWAY",
  "AI_GATEWAY_TOKEN",
  "CODEX_MODEL",
  "CODEX_HOME",
  "CODEX_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "NO_PROXY",
  "no_proxy"
])
  delete process.env[name];
/** The environment of every command the probe runs but Codex: `npm`, whose install runs the candidate's lifecycle scripts. */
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
const { codexDriver, CODEX_COMPACT_PROMPT } = await dist(
  "codex/daemon/index.js"
);
const { codexEgress } = await dist("codex/egress.js");
const { OPENAI_PLACEHOLDER_HOST } = await dist("codex/placeholder.js");
const { itemCompletedCard, itemStartedCard } = await dist("codex/cards.js");
const { VERIFIED_CODEX_VERSION } = await dist("codex/verified.js");

// --- which version ------------------------------------------------------------

const version = resolveVersion(spec ?? "latest");
if (!spec && !record && !live && version === VERIFIED_CODEX_VERSION) {
  console.log(`${PACKAGE}@latest is ${version}, already the verified version.`);
  process.exit(0);
}
console.log(
  `Probing ${PACKAGE}@${version} (verified: ${VERIFIED_CODEX_VERSION}, ` +
    `upstream: ${live ? "AI Gateway" : "a fake Responses API"}).`
);

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "codex-probe-")));
const homes = path.join(tmp, "homes");
const work = path.join(tmp, "work");
/**
 * Codex's own temporary files. Not a parent of the homes: Codex warns of a
 * `CODEX_HOME` under the system's temporary directory, which a container's
 * homes never are.
 */
const scratch = path.join(tmp, "scratch");
mkdirSync(work);
mkdirSync(scratch);

const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok, detail });

/** Every request Codex sent the model's placeholder host, in order. */
const requests = [];
/** Every request outside the hosts the probe stands in for. */
const refused = [];
/** The JSON-RPC methods the session's tools were asked. */
const toolCalls = [];
/** Each process, with what it wrote and was written. */
const spawns = [];
/** What the session host was asked to write to memory, by path. */
const synced = [];
/** The fake's late answer, held until the probe lets it finish. */
const late = { streaming: deferred(), release: deferred() };
/**
 * What the fake answers the conversation's next model calls, in order, set by
 * each run; the probe's reply once it runs out.
 */
let script = [];
/** The conversation's thread, as the last thread/start or thread/resume answered. */
let rootThread;

/** The run being read, whose lines and events the tee records. */
let current;
/** What the session host hands the next run. */
let prelude = {
  version: "v1",
  definition: {
    soul: MARK.soul,
    skills: [
      {
        name: SKILL,
        files: [
          {
            path: "SKILL.md",
            content: `---\nname: ${SKILL}\ndescription: ${MARK.skill} use when the probe asks.\n---\n\nDo what the probe asks.\n`
          }
        ]
      }
    ],
    mcpServers: []
  },
  memory: [
    {
      path: "memory_summary.md",
      content: SUMMARY,
      writtenAt: 1,
      writtenBy: "probe"
    }
  ]
};

try {
  const bin = install(version);
  // Codex inherits this process's environment, as it inherits the daemon's
  // in a container, so it gets what a container's has and nothing of this
  // machine's. The driver's command names `codex`, as the image's PATH
  // resolves it.
  const PATH = `${path.dirname(bin)}${path.delimiter}${process.env.PATH}`;
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, { PATH, TMPDIR: scratch });

  // The `AI` binding the rule forwards through, as a Worker's would. Codex's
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
        return new Response(`not the gateway's openai path: ${url}`, {
          status: 400
        });
      if (gatewayLive) {
        const headers = new Headers(request.headers);
        headers.set("cf-aig-authorization", `Bearer ${gatewayLive.token}`);
        // The REST URL's `openai` base is `api.openai.com/v1`, so its path
        // drops the `v1/` the binding's native route takes whole.
        return fetch(
          `https://gateway.ai.cloudflare.com/v1/${gatewayLive.account}/${gatewayLive.gateway}/openai/${endpoint.replace(/^v1\//, "")}`,
          {
            method: request.method,
            headers,
            body: request.body,
            duplex: "half"
          }
        );
      }
      return fake(
        new Request(`https://api.openai.com/${endpoint}`, request),
        requests[id]
      );
    }
  };

  const rule = codexEgress();
  const plan = egressPlan([rule], SANDBOX_NAME);
  // The rule's environment is the daemon's in a container, which every turn
  // inherits.
  Object.assign(process.env, plan.env);
  const egress = (request) =>
    sandboxEgress(request, [...plan.http, ...plan.https], { AI: ai }, [rule]);

  const proxy = await listen(egress);
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;

  const adapter = sessionAdapter({
    driver: codexDriver({
      id: "probe",
      ...(gatewayLive ? { model: gatewayLive.model } : {}),
      env: {
        HTTP_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        // HTTPS too, though nothing should use it: a client that does reaches
        // the proxy's `CONNECT` refusal and the report, not the network.
        HTTPS_PROXY: proxyUrl,
        https_proxy: proxyUrl,
        TMPDIR: scratch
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
  const conversation = rootThread;
  const first = modelCalls(runs.plain)[0];
  const surface = first ? surfaceOf(first) : { tools: [], namespaces: [] };
  check(
    "the soul, the memory summary, the skill and the session's tools reach the model",
    Boolean(first) &&
      [MARK.soul, MARK.memory, SKILL, MARK.instructions].every((mark) =>
        carries(first, mark)
      ) &&
      surface.deferred.includes("mcp__harness"),
    first
      ? `missing: ${[MARK.soul, MARK.memory, SKILL, MARK.instructions].filter((mark) => !carries(first, mark)).join(", ") || "none"}; deferred: ${surface.deferred.join(", ") || "none"}`
      : "no model call"
  );
  check(
    "Codex's own question tool and its agents are on",
    Boolean(first) &&
      surface.namespaces.some((ns) =>
        /^functions:.*\brequest_user_input_async\b/.test(ns)
      ) &&
      surface.namespaces.some((ns) => ns.startsWith("collaboration:")),
    JSON.stringify(surface)
  );

  if (!live) {
    runs.steered = await run(
      session,
      "steered",
      SAY.tool,
      async (turn) => {
        await turn.said(rootItemStarted("commandExecution"));
        turn.steered = session.steer(SAY.steer);
      },
      [{ tool: "for i in 1 2 3; do sleep 1; done" }]
    );
    checkRun("steered run", runs.steered);
    check(
      "an input sent while a tool runs is folded into the turn",
      runs.steered.steered === true &&
        rootTurns(runs.steered).length === 1 &&
        userItems(runs.steered).length === 2 &&
        modelCalls(runs.steered).some((r) => carries(r, SAY.steer)),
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
        turn.steered = session.steer(SAY.after);
        await turn.said((line) => line.method === "turn/completed");
      },
      [
        { text: ANSWERS.late, hold: late.release.promise },
        { text: ANSWERS.after }
      ]
    );
    late.release.resolve();
    check(
      "an input sent while the answer streams restarts the turn, and the dropped answer is never said",
      runs.late.steered === true &&
        rootTurns(runs.late).length === 1 &&
        runs.late.outcome?.status === "done" &&
        runs.late.outcome.text === ANSWERS.after &&
        !texts(runs.late).includes(ANSWERS.late) &&
        userItems(runs.late).length === 2,
      describeRun(runs.late)
    );

    const exitsBefore = exits().length;
    runs.interrupted = await run(
      session,
      "interrupted",
      SAY.long,
      async (turn) => {
        await turn.said(rootItemStarted("commandExecution"));
        turn.steered = session.steer(SAY.folded);
        await turn.said(rootItemStarted("userMessage"), 2);
        turn.abort();
      },
      [{ tool: "for i in $(seq 60); do sleep 1; done" }]
    );
    // Long enough for a turn Codex started on its own to reach the model.
    const callsAfter = requests.length;
    await sleep(3_000);
    check(
      "an abort ends the turn with the input folded into it, and Codex lives and starts nothing",
      runs.interrupted.outcome?.status === "unanswered" &&
        runs.interrupted.outcome.reason === "aborted" &&
        rootTurns(runs.interrupted).at(-1)?.status === "interrupted" &&
        exits().length === exitsBefore &&
        !requests.slice(callsAfter).some((r) => isMain(r)),
      describeRun(runs.interrupted)
    );

    runs.message = await run(session, "message", SAY.message, undefined, [
      {
        fn: "send_message_to_user_async",
        ns: "functions",
        args: { message: MARK.message }
      }
    ]);
    checkRun("run that messages the person", runs.message);
    check(
      "a message Codex sends the person mid-turn reaches them, and is not the answer",
      texts(runs.message).includes(MARK.message) &&
        runs.message.outcome?.text === REPLY,
      describeRun(runs.message)
    );

    runs.question = await run(session, "question", SAY.question, undefined, [
      {
        fn: "request_user_input_async",
        ns: "functions",
        args: {
          questions: [
            { title: MARK.question, options: ["main", "dev"] },
            { title: `${MARK.question} free` }
          ]
        }
      }
    ]);
    checkRun("run that asks a question", runs.question);
    check(
      "a question Codex's own tool asks is the run's ask, said nowhere else, and the turn goes on to answer",
      JSON.stringify(asks(runs.question).map((event) => event.ask)) ===
        JSON.stringify([
          {
            questions: [
              {
                question: MARK.question,
                options: [{ label: "main" }, { label: "dev" }]
              },
              { question: `${MARK.question} free` }
            ]
          }
        ]) &&
        !texts(runs.question).some((text) => text.includes(MARK.question)) &&
        runs.question.outcome?.text === REPLY,
      JSON.stringify({
        asks: asks(runs.question),
        run: describeRun(runs.question)
      })
    );

    runs.remember = await run(session, "remember", SAY.remember, undefined, [
      {
        tool:
          `mkdir -p "$CODEX_HOME/memories_v2/${path.dirname(NOTE)}" && ` +
          `printf -- '- takes tea black\\n' > "$CODEX_HOME/memories_v2/${NOTE}"`
      }
    ]);
    checkRun("remember run", runs.remember);
    const syncedPaths = [...new Set(synced.map((write) => write.path))];
    check(
      "a note Codex writes reaches the identity's memory, and its own files do not",
      syncedPaths.includes(NOTE) &&
        !syncedPaths.some((p) =>
          /^(\.git|\.codex-baseline)\/|^phase2_workspace_diff\.md$|\/instructions\.md$/.test(
            p
          )
        ),
      `synced: ${syncedPaths.join(", ") || "nothing"}`
    );

    runs.helper = await run(session, "helper", SAY.helper, undefined, [
      { spawn: "for i in $(seq 60); do sleep 1; done" }
    ]);
    checkRun("run that leaves an agent working", runs.helper);
    const helperThreads = agentThreads(runs.helper);
    await waitFor(
      () =>
        helperThreads.length > 0 &&
        helperThreads.every((thread) =>
          turnsOf(runs.helper, thread).some((t) => t.status !== "inProgress")
        ),
      10_000
    );
    check(
      "an agent still working when the run ends is stopped, named, and kept out of the transcript",
      helperThreads.length === 1 &&
        turnsOf(runs.helper, helperThreads[0]).at(-1)?.status ===
          "interrupted" &&
        notes(runs.helper).some((note) =>
          /^Stopped .+, still working when the run ended$/.test(note.text)
        ) &&
        !notes(runs.helper).some((note) => note.text.includes("seq 60")),
      describeRun(runs.helper)
    );

    // The agent the last run left, given more work by this one.
    const followed = deferred();
    runs.followup = await run(
      session,
      "followup",
      SAY.followup,
      async (turn) => {
        await turn.said(
          (line) =>
            line.method === "turn/completed" &&
            line.params?.threadId === helperThreads[0]
        );
        followed.resolve();
      },
      [
        {
          fn: "followup_task",
          ns: "collaboration",
          args: {
            target: helperThreads[0],
            message: `${MARK.task}: answer again.`
          }
        },
        { text: REPLY, hold: followed.promise }
      ]
    );
    followed.resolve();
    check(
      "an agent an earlier run started works on a follow-up this run gives it",
      runs.followup.outcome?.status === "done" &&
        turnsOf(runs.followup, helperThreads[0]).at(-1)?.status ===
          "completed" &&
        !runs.followup.logs.some((log) => /outside its run/.test(log)),
      describeRun(runs.followup)
    );

    runs.helperAbort = await run(
      session,
      "helper-abort",
      SAY.helperAbort,
      async (turn) => {
        await turn.said(
          (line) =>
            line.method === "turn/started" &&
            line.params?.threadId !== rootThread
        );
        await turn.said(rootItemStarted("commandExecution"));
        turn.abort();
      },
      [
        { spawn: "for i in $(seq 60); do sleep 1; done" },
        { tool: "for i in $(seq 60); do sleep 1; done" }
      ]
    );
    const abortThreads = agentThreads(runs.helperAbort);
    await waitFor(
      () =>
        abortThreads.every((thread) =>
          turnsOf(runs.helperAbort, thread).some(
            (t) => t.status !== "inProgress"
          )
        ),
      10_000
    );
    check(
      "an abort stops the agents the turn started too",
      runs.helperAbort.outcome?.status === "unanswered" &&
        abortThreads.length === 1 &&
        turnsOf(runs.helperAbort, abortThreads[0]).at(-1)?.status ===
          "interrupted",
      describeRun(runs.helperAbort)
    );
  }

  const spawnsBefore = spawns.length;
  prelude = {
    ...prelude,
    version: "v2",
    definition: { ...prelude.definition, soul: MARK.newSoul },
    compactInstructions: MARK.compact
  };
  runs.resumed = await run(session, "resumed", SAY.plain);
  checkRun("run on a new Definition version", runs.resumed);
  const calls = modelCalls(runs.resumed);
  const refresh = requestsOf(runs.resumed).find((r) => isCompaction(r));
  check(
    "a new Definition version respawns Codex on its conversation and compacts, so the new soul is sent",
    spawns.length === spawnsBefore + 1 &&
      rootThread === conversation &&
      calls.length > 0 &&
      calls.every((r) => carries(r, MARK.newSoul) && !carries(r, MARK.soul)) &&
      notes(runs.resumed).some((note) => /new Definition/.test(note.text)),
    `spawns: ${spawns.length - spawnsBefore}; ${conversation} → ${rootThread}; ${describeRun(runs.resumed)}`
  );
  if (!live)
    check(
      "the compaction asks with Codex's prompt and the deployment's instructions",
      Boolean(refresh) &&
        carries(refresh, MARK.compact) &&
        carries(refresh, CODEX_COMPACT_PROMPT.split("\n")[0]),
      refresh ? `${refresh.method} ${refresh.path}` : "no compaction request"
    );

  if (!live) {
    const compactions = requests.filter((r) => isCompaction(r)).length;
    runs.compacted = await run(session, "compacted", COMPACT_INPUT);
    check(
      "/compact runs on the same process, with the deployment's instructions",
      runs.compacted.outcome?.status === "done" &&
        spawns.length === spawnsBefore + 1 &&
        requests.filter((r) => isCompaction(r)).length === compactions + 1 &&
        requestsOf(runs.compacted).some(
          (r) => isCompaction(r) && carries(r, MARK.compact)
        ),
      describeRun(runs.compacted)
    );

    runs.compactSteered = await run(
      session,
      "compact-steered",
      SAY.tool,
      async (turn) => {
        await turn.said(rootItemStarted("commandExecution"));
        turn.steered = session.steer(COMPACT_INPUT);
      },
      [{ tool: "for i in 1 2 3; do sleep 1; done" }]
    );
    check(
      "/compact sent while a tool runs waits for the turn, whose answer is said, and then compacts",
      runs.compactSteered.steered === true &&
        runs.compactSteered.outcome?.status === "done" &&
        rootTurns(runs.compactSteered)
          .map((t) => t.status)
          .join() === "completed,completed" &&
        texts(runs.compactSteered).includes(REPLY) &&
        requestsOf(runs.compactSteered).some((r) => isCompaction(r)),
      describeRun(runs.compactSteered)
    );
  }

  // A new container: a disk with nothing on it, and what the adapter kept.
  await session.close();
  const firstContainer = requests.filter((r) => isConsolidation(r)).length;
  const moved = () => {
    rmSync(homes, { recursive: true, force: true });
    return open(adapter, "probe-session", [...kept], kept);
  };
  const restored = await moved();
  runs.restored = await run(restored, "restored", SAY.plain);
  checkRun("run in a new container", runs.restored);
  check(
    "a new container restores the conversation and resumes it",
    rootThread === conversation &&
      !notes(runs.restored).some((note) => /resume/i.test(note.text)),
    `${conversation} → ${rootThread}`
  );
  if (!live) {
    // Codex's memory work starts with the process and runs beside the run,
    // and what it writes goes back at the end of the next run.
    await sleep(MEMORY_WAIT_MS);
    runs.settle = await run(restored, "settle", SAY.plain);
  }
  await restored.close();

  if (!live) {
    const before = requests.filter((r) => isConsolidation(r)).length;
    const settled = await moved();
    runs.settled = await run(settled, "settled", SAY.plain);
    await sleep(MEMORY_WAIT_MS);
    await settled.close();
    const after = requests.filter((r) => isConsolidation(r)).length;
    const syncedPaths = new Set(synced.map((write) => write.path));
    check(
      "Codex consolidates memory it has not seen, its artifacts reach the identity, and a container with nothing new starts none",
      firstContainer > 0 && syncedPaths.has("MEMORY.md") && after === before,
      `first container: ${firstContainer}; second: ${before - firstContainer}; third: ${after - before}; synced: ${[...syncedPaths].join(", ")}`
    );
  }

  const missing = await open(
    adapter,
    "probe-missing",
    [{ kind: "state", values: { conversation: UNKNOWN_THREAD } }],
    []
  );
  runs.unresumable = await run(missing, "unresumable", SAY.plain);
  await missing.close();
  proxy.close();
  checkRun("run whose conversation is gone", runs.unresumable);
  check(
    "a conversation Codex cannot resume is started anew, saying so",
    rootThread !== UNKNOWN_THREAD &&
      notes(runs.unresumable).some((note) =>
        /Could not resume/.test(note.text)
      ),
    describeRun(runs.unresumable)
  );

  // Every intercepted request, not the ones that got through: a request the
  // egress refused never reaches upstream, and would otherwise go unseen.
  const forwarded = requests.filter((r) => r.upstream);
  check(
    "the model calls reached AI Gateway at OpenAI's path, and nothing else did",
    forwarded.length > 0 &&
      forwarded.every(
        (r) =>
          r.gateway === `${GATEWAY_PREFIX}${r.path.slice(1)}` &&
          r.path.split("?")[0] === "/v1/responses"
      ),
    `${forwarded.length} of ${requests.length} forwarded`
  );
  check(
    "no request left with a key",
    forwarded.every(
      (r) => !("authorization" in r.upstream) && !("x-api-key" in r.upstream)
    )
  );
  check(
    "each forwarded request names its session to the gateway",
    forwarded.every(
      (r) =>
        r.upstream["cf-aig-metadata"] ===
        JSON.stringify({ sandbox: SANDBOX_NAME })
    )
  );
  const stderr = spawns.map((s) => s.exit?.stderr ?? "").join("\n");
  const warned = spawns.flatMap((s) =>
    s.lines.filter((line) => /configWarning|deprecationNotice/.test(line))
  );
  check(
    "Codex knows every configuration key the driver writes",
    !IGNORED_KEY.test(stderr) && warned.length === 0,
    [
      ...stderr.split("\n").filter((line) => IGNORED_KEY.test(line)),
      ...warned
    ].join(" | ")
  );

  const capture = {
    version,
    // What the fake answered, so a spec reading the runs knows what to expect.
    fake: { reply: REPLY, answers: ANSWERS },
    surface,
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
        /VERIFIED_CODEX_VERSION = "[^"]*"/,
        `VERIFIED_CODEX_VERSION = "${version}"`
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
  console.error(`probe-codex: ${err instanceof Error ? err.stack : err}`);
  process.exitCode = 1;
} finally {
  late.release.resolve();
  for (const spawned of spawns) spawned.handle?.kill(true);
  if (keep) {
    writeFileSync(path.join(tmp, "requests.json"), JSON.stringify(requests));
    writeFileSync(
      path.join(tmp, "spawns.json"),
      JSON.stringify(
        spawns.map(({ argv, lines, exit }) => ({ argv, lines, exit }))
      )
    );
    console.log(
      `Kept ${tmp}, with the requests and the processes' lines in requests.json and spawns.json.`
    );
  } else rmSync(tmp, { recursive: true, force: true });
  // Codex's own children, or the proxy's sockets, must not hold the probe open.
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
 * open: `said` waits for Codex to say something, `abort` stops the run.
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
        `${label}: Codex never said what the probe waited for`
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
    const n = parsedLines(turn).filter((line) => waiter.match(line)).length;
    if (n >= waiter.count) waiter.resolve();
  }
}

/** The spawn, with what crosses the process's stdin and stdout recorded. */
function tee(spawn) {
  return (command, on) => {
    const spawned = {
      argv: [...command.argv],
      written: [],
      lines: [],
      exit: undefined
    };
    spawns.push(spawned);
    const handle = spawn(command, {
      line(text) {
        spawned.lines.push(text);
        const thread = threadOfResponse(text);
        if (thread) rootThread = thread;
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

/** The thread a `thread/start` or `thread/resume` answered with: only the conversation's are asked for. */
function threadOfResponse(text) {
  try {
    const message = JSON.parse(text);
    return message.method === undefined
      ? message.result?.thread?.id
      : undefined;
  } catch {
    return undefined;
  }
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
    synced.push(...writes);
    // Applied, as the identity applies them, so the next prelude carries them.
    if (prelude.memory) {
      const files = new Map(prelude.memory.map((file) => [file.path, file]));
      for (const write of writes) {
        if (write.content === null) files.delete(write.path);
        else
          files.set(write.path, {
            path: write.path,
            content: write.content,
            writtenAt: write.writtenAt,
            writtenBy: "probe-session"
          });
      }
      prelude = { ...prelude, memory: [...files.values()] };
    }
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

/** A line that starts an item of `type` on the conversation's thread. */
function rootItemStarted(type) {
  return (line) =>
    line.method === "item/started" &&
    line.params?.threadId === rootThread &&
    line.params?.item?.type === type;
}

/** Each turn of `thread` the run saw, with how it ended. */
function turnsOf(turn, thread) {
  const turns = new Map();
  for (const line of parsedLines(turn)) {
    if (line.params?.threadId !== thread) continue;
    if (line.method === "turn/started")
      turns.set(line.params.turn.id, {
        id: line.params.turn.id,
        status: "inProgress"
      });
    if (line.method === "turn/completed")
      turns.set(line.params.turn.id, {
        id: line.params.turn.id,
        status: line.params.turn.status,
        error: line.params.turn.error?.message
      });
  }
  return [...turns.values()];
}

function rootTurns(turn) {
  return turnsOf(turn, rootThread);
}

/** The conversation's user items: one per input that reached Codex. */
function userItems(turn) {
  return parsedLines(turn).filter(
    (line) =>
      line.method === "item/completed" &&
      line.params?.threadId === rootThread &&
      line.params?.item?.type === "userMessage"
  );
}

/** The threads the conversation's agent items named. */
function agentThreads(turn) {
  const threads = new Set();
  for (const line of parsedLines(turn)) {
    const item = line.params?.item;
    if (line.params?.threadId !== rootThread || !AGENT_ITEMS.has(item?.type))
      continue;
    if (item.agentThreadId) threads.add(item.agentThreadId);
    for (const id of item.receiverThreadIds ?? []) threads.add(id);
  }
  return [...threads];
}

/** What the run told the person on its way. */
function said(turn) {
  return turn.events
    .map((event) =>
      event.type === "raw" ? readSessionEvent(event.value) : undefined
    )
    .filter(Boolean);
}

function texts(turn) {
  return said(turn)
    .filter((event) => event.kind === "text")
    .map((event) => event.text);
}

function asks(turn) {
  return said(turn).filter((event) => event.kind === "ask");
}

function notes(turn) {
  return said(turn)
    .filter((event) => event.kind === "note")
    .map((event) => event.note);
}

function requestsOf(turn) {
  return requests.slice(turn.requestsFrom, turn.requestsTo);
}

function isResponses(request) {
  return request.path.split("?")[0] === "/v1/responses";
}

/** Whether a call carries a tool's output: the answer to the fake's last call. */
function outputs(request) {
  return (request.body?.input ?? []).some((item) => /output/.test(item.type));
}

/** Codex's memory work, which runs in the memory folder. */
function isConsolidation(request) {
  return isResponses(request) && /memories_v2<\/cwd>/.test(request.text ?? "");
}

function isCompaction(request) {
  return (
    isResponses(request) &&
    !isConsolidation(request) &&
    carries(request, CODEX_COMPACT_PROMPT.split("\n")[0])
  );
}

/** An agent's call: it carries its task, and was not the call that started it. */
function isAgent(request) {
  return (
    isResponses(request) &&
    carries(request, MARK.task) &&
    !(request.body?.input ?? []).some(
      (item) => item.type === "function_call" && item.name === "spawn_agent"
    )
  );
}

/** A call of the conversation itself: one that carries a soul. */
function isMain(request) {
  return (
    isResponses(request) &&
    !isConsolidation(request) &&
    !isCompaction(request) &&
    !isAgent(request) &&
    (carries(request, MARK.soul) || carries(request, MARK.newSoul))
  );
}

function modelCalls(turn) {
  return requestsOf(turn).filter((r) => isMain(r));
}

function carries(request, text) {
  return request.text?.includes(text) ?? false;
}

/**
 * The tools a model call offers: its own, each namespace's, and the
 * namespaces it lists as deferred.
 */
function surfaceOf(request) {
  const body = request.body ?? {};
  const additional = (body.input ?? []).find(
    (item) => item.type === "additional_tools"
  );
  const listed = (request.text ?? "").split("Deferred tool namespaces:")[1];
  const deferred = listed
    ? [...listed.split("</tools>")[0].matchAll(/\\n- ([A-Za-z0-9_-]+):/g)].map(
        (m) => m[1]
      )
    : [];
  return {
    tools: (body.tools ?? []).map((tool) => tool.name ?? tool.type).sort(),
    namespaces: (additional?.tools ?? [])
      .map(
        (ns) =>
          `${ns.name ?? ns.type}: ${(ns.tools ?? []).map((tool) => tool.name).join(", ")}`
      )
      .sort(),
    deferred: deferred.sort()
  };
}

function describeRun(turn) {
  return JSON.stringify({
    outcome: turn.outcome,
    steered: turn.steered,
    turns: rootTurns(turn).map((t) => t.status),
    inputs: userItems(turn).length,
    texts: texts(turn),
    notes: notes(turn).map((note) => note.text),
    logs: turn.logs.filter((log) => !/^info: (tokens|rate limits)/.test(log))
  });
}

/** A run that answered with the fake's reply, and whose lines the driver reads. */
function checkRun(label, turn) {
  const lines = parsedLines(turn);
  check(
    `${label}: every line is JSON-RPC`,
    lines.length === turn.lines.length &&
      lines.every((line) => line.method !== undefined || line.id !== undefined),
    `${turn.lines.length - lines.length} not JSON`
  );
  check(
    `${label}: answered`,
    turn.outcome?.status === "done" &&
      rootTurns(turn).every((t) => t.status === "completed"),
    describeRun(turn)
  );
  if (live) return;
  check(
    `${label}: the reply is the fake's`,
    turn.outcome?.text === REPLY,
    JSON.stringify(turn.outcome)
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
 * Codex, in a directory of its own. The machine's `codex` is not touched. The
 * binary arrives as the platform's optional dependency, so no install script
 * needs approving.
 */
function install(target) {
  const prefix = path.join(tmp, "cli");
  mkdirSync(prefix);
  writeFileSync(path.join(prefix, "package.json"), "{}");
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
  const bin = path.join(prefix, "node_modules/.bin/codex");
  const reported = execFileSync(bin, ["--version"], {
    encoding: "utf8",
    env: TOOL_ENV
  }).trim();
  if (!reported.endsWith(` ${target}`)) {
    throw new Error(`installed ${target}, but it reports ${reported}.`);
  }
  return bin;
}

/**
 * The platform's interception, as a proxy. Codex sends the placeholder hosts'
 * requests here in absolute form, plain HTTP as in the container: the model's
 * to the egress, the session's tools to {@link tools}. Anything else, a `CONNECT`
 * included, is refused and named in the report, so the probe never reaches a
 * host it does not know about.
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
    if (url?.host !== OPENAI_PLACEHOLDER_HOST) {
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
    if (body.length > 0) {
      entry.text = await decoded(body, req.headers["content-encoding"]);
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
      entry.status = response.status;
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
        for await (const chunk of response.body) {
          if (res.destroyed) break;
          res.write(chunk);
        }
      res.end();
    } catch (err) {
      if (res.headersSent) return void res.destroy();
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

/** A request body as text, undoing the compression Codex may send it with. */
async function decoded(body, encoding) {
  if (!encoding || encoding === "identity") return body.toString("utf8");
  const format = { zstd: "zstd", gzip: "gzip", br: "brotli" }[encoding];
  if (!format) return body.toString("utf8");
  const zlib = await import("node:zlib");
  const inflate = {
    zstd: zlib.zstdDecompressSync,
    gzip: zlib.gunzipSync,
    brotli: zlib.brotliDecompressSync
  }[format];
  return inflate ? inflate(body).toString("utf8") : body.toString("utf8");
}

/**
 * The session's own tools, as just enough of an MCP server over streamable
 * HTTP for a client to list them: core's tool server answers here in a
 * sandbox, with instructions that name its tools, which Codex shows as the
 * namespace's description.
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
        serverInfo: { name: "harness", version: "probe" },
        instructions: `${MARK.instructions}: to ask the person, call ask_user.`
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

// --- the fake Responses API ------------------------------------------------------

/**
 * Just enough of the backend for the probe's turns, and a 404 naming the
 * rest. A model call of the conversation takes the next answer of the run's
 * {@link script}; an agent's, a compaction's and Codex's memory work each get
 * an answer of their own.
 */
async function fake(request, entry) {
  const url = request.url ? new URL(request.url).pathname : "";
  if (url === "/v1/responses" && request.method === "POST") {
    if (isConsolidation(entry))
      return answer(
        outputs(entry)
          ? [{ text: "consolidated" }]
          : [
              {
                tool:
                  `printf '%b' ${JSON.stringify(SUMMARY)} > "$CODEX_HOME/memories_v2/memory_summary.md" && ` +
                  `printf -- '- ${MARK.memory}\\n' > "$CODEX_HOME/memories_v2/MEMORY.md"`
              }
            ]
      );
    if (isCompaction(entry)) return answer([{ text: MARK.summary }]);
    if (isAgent(entry)) {
      return answer(
        outputs(entry)
          ? [{ text: "agent-done" }]
          : [{ tool: script.agent ?? "sleep 1" }]
      );
    }
    const next = isMain(entry) ? script.shift() : undefined;
    if (DEBUG)
      console.error(
        `fake: ${isMain(entry) ? "main" : "other"} call, ${JSON.stringify(next)}`
      );
    if (next?.spawn) {
      script.agent = next.spawn;
      return answer([
        {
          fn: "spawn_agent",
          ns: "collaboration",
          args: {
            task_name: `probe_agent_${hex()}`,
            message: `${MARK.task}: run the command, then answer.`,
            fork_turns: "none"
          }
        }
      ]);
    }
    if (next?.tool) return answer([{ tool: next.tool }]);
    if (next?.fn) return answer([next]);
    if (next?.hold) {
      late.streaming.resolve();
      return answer([{ text: next.text, hold: next.hold }]);
    }
    return answer([{ text: next?.text ?? REPLY }]);
  }
  return Response.json(
    { error: { message: `not in the probe's fake backend: ${url}` } },
    { status: 404 }
  );
}

/**
 * A model response as the Responses API streams it. A text held by `hold`
 * stops after its first delta until the promise settles, which is how the
 * probe keeps an answer streaming.
 */
function answer(items) {
  const event = (type, data) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const id = `resp_${hex()}`;
  const chunks = [
    event("response.created", {
      response: { id, object: "response", status: "in_progress", output: [] }
    })
  ];
  const output = [];
  items.forEach((item, index) => {
    let done;
    if (item.text !== undefined) {
      done = {
        id: `msg_${hex()}`,
        type: "message",
        role: "assistant",
        status: "completed",
        phase: "final_answer",
        content: [{ type: "output_text", text: item.text, annotations: [] }]
      };
      chunks.push(
        event("response.output_item.added", {
          output_index: index,
          item: { ...done, status: "in_progress", content: [] }
        }),
        event("response.output_text.delta", {
          item_id: done.id,
          output_index: index,
          content_index: 0,
          delta: item.text
        })
      );
      if (item.hold) chunks.push(item.hold);
    } else if (item.tool !== undefined) {
      done = {
        id: `ctc_${hex()}`,
        type: "custom_tool_call",
        status: "completed",
        call_id: `call_${hex()}`,
        name: "exec",
        input:
          `const r = await tools.exec_command({ cmd: ${JSON.stringify(item.tool)}, yield_time_ms: 120000 });\n` +
          "text(r.output);"
      };
      chunks.push(
        event("response.output_item.added", {
          output_index: index,
          item: { ...done, status: "in_progress", input: "" }
        })
      );
    } else {
      done = {
        id: `fc_${hex()}`,
        type: "function_call",
        status: "completed",
        call_id: `call_${hex()}`,
        name: item.fn,
        namespace: item.ns,
        arguments: JSON.stringify(item.args)
      };
      chunks.push(
        event("response.output_item.added", {
          output_index: index,
          item: { ...done, status: "in_progress", arguments: "" }
        })
      );
    }
    chunks.push(
      event("response.output_item.done", { output_index: index, item: done })
    );
    output.push(done);
  });
  chunks.push(
    event("response.completed", {
      response: {
        id,
        object: "response",
        status: "completed",
        output,
        usage: {
          input_tokens: 11,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 7,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 18
        }
      }
    })
  );
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (const chunk of chunks) {
          if (typeof chunk === "string")
            controller.enqueue(encoder.encode(chunk));
          else await chunk;
        }
        controller.close();
      }
    }),
    { headers: { "content-type": "text/event-stream" } }
  );
}

// --- the capture and the report ----------------------------------------------------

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

/** The run's lines, with this machine's temporary paths taken out. */
function normalizeLines(lines) {
  return lines.map((line) => line.split(tmp).join("/probe"));
}

/**
 * What a capture says, for comparing two: each endpoint's header values, the
 * fields of each kind of line, and the item types the conversation produced.
 * Codex's own version is taken out of the values, so a bump alone is not a
 * difference.
 */
function shape(capture) {
  const requests = new Map();
  for (const request of capture.requests) {
    const key = `${request.method} ${request.path.split("?")[0]}`;
    const headers = requests.get(key) ?? new Map();
    for (const [name, value] of Object.entries(request.headers)) {
      const seen = headers.get(name) ?? new Set();
      seen.add(value.split(capture.version).join("<version>"));
      headers.set(name, seen);
    }
    requests.set(key, headers);
  }
  const lines = new Map();
  for (const line of Object.values(capture.runs).flat()) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (!message.method) continue;
    const item = message.params?.item;
    const kind = item?.type ? `${message.method} ${item.type}` : message.method;
    const keys = new Set([
      ...(lines.get(kind) ?? []),
      ...Object.keys(message.params ?? {}),
      ...Object.keys(item ?? {}).map((key) => `item.${key}`)
    ]);
    lines.set(kind, keys);
  }
  return { requests, lines, surface: capture.surface };
}

/** Item types of the conversation that make no card and are not read otherwise. */
function uncarded(capture) {
  const read = new Set(["userMessage", "agentMessage"]);
  const types = new Set();
  for (const line of Object.values(capture.runs).flat()) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    const item = message.params?.item;
    if (!item?.type || read.has(item.type)) continue;
    const card =
      message.method === "item/started"
        ? itemStartedCard(item)
        : message.method === "item/completed"
          ? itemCompletedCard(item)
          : undefined;
    if (message.method === "item/completed" && !card) types.add(item.type);
  }
  return [...types];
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
  const unforwarded = requests
    .filter((r) => r.status === 404 && !r.upstream)
    .map((r) => `${r.method} ${r.path.split("?")[0]}`);
  if (unforwarded.length > 0) {
    console.log(
      `\nNot forwarded by the egress: ${[...new Set(unforwarded)].join(", ")}`
    );
  }
  console.log(
    `\nThe session's tools were asked: ${[...new Set(toolCalls)].join(", ") || "nothing"}`
  );
  console.log(`The model is offered: ${JSON.stringify(capture.surface)}`);
  const missing = uncarded(capture);
  if (missing.length > 0)
    console.log(`Items that make no card: ${missing.join(", ")}`);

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
  for (const part of ["tools", "namespaces", "deferred"]) {
    const a = new Set(was.surface?.[part] ?? []);
    const b = new Set(now.surface?.[part] ?? []);
    for (const name of b) if (!a.has(name)) changes.push(`+ ${part} ${name}`);
    for (const name of a) if (!b.has(name)) changes.push(`- ${part} ${name}`);
  }

  console.log(`\nAgainst the capture of ${before.version}:`);
  console.log(
    changes.length === 0
      ? "  no difference"
      : changes.map((c) => `  ${c}`).join("\n")
  );
}

// --- small things ----------------------------------------------------------------

function hex() {
  return randomBytes(6).toString("hex");
}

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

/** Until `ready()` holds, or `ms` passes. */
async function waitFor(ready, ms) {
  const until = Date.now() + ms;
  while (!ready() && Date.now() < until) await sleep(200);
}

function fail(message) {
  console.error(`probe-codex: ${message}`);
  process.exit(1);
}
