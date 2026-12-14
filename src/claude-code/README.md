# `@dynamicagents/agents-plugins/claude-code`

A core **harness** whose sessions are the **Claude Code CLI**: one context, one
[`/sandbox`](../sandbox/) container, one long-lived `claude -p` that takes new
input while it works.

## Why this exists

A Claude **subscription** credential does not work for raw Messages API calls on
a frontier model. Every Opus call returns `429` in ~10 ms at zero tokens, and
Sonnet follows; Haiku 4.5 is the sole exception, and it rejects the
`output_config.effort` field a reasoning agent is built around. Holding two
credentials on separate accounts does not clear it — both refuse the same request.

The same credential, sent by the Claude Code client, succeeds: Opus 5, Sonnet 5
and Haiku 4.5 all answer, at `service_tier: standard`. **The harness is the
unlock, not the credential.** So the way to reach those models on a subscription
is to run the sanctioned client, which is what this plugin makes delegable.

## The shape: a session sandbox per context

Claude Code brings its own tools, its own loop and its own context management, so
there is nothing for an agent loop to drive. A step agent hands it the whole
conversation instead: its `harness()` returns `claudeCodeHarness(...)`, and each
context's session is a `ClaudeCodeSession` sandbox, named for the step agent, its
binding and name, and the context (`sessionSandboxName`), whose container runs one
CLI process for as long as the container lives.

What the session adds over the CLI is core's: the runs, their events and the push
to the step agent are `SessionRuns` and `SessionEventOutbox` from
`@dynamicagents/agents-core/harness`, so a run here settles exactly as a `think`
session's does. The mechanism between the two is
[`/sandbox`](../sandbox/)'s, and names no CLI; this subpath is the Claude-specific
half: the driver the image's daemon runs, the credential swap, and the parse.

**Input steers.** An input that arrives while a run is working is written to the
CLI's stdin at once, under an id of its own. A line written while a tool runs is
folded into that turn; one written as the answer streams runs as a turn of its
own, and the run waits for it, so the earlier answer reaches the person as text
and the later one ends the run. A run ends once every line it wrote has finished.

**Abort interrupts.** The CLI is sent `interrupt` with `cancel_queued`, which ends
its turn and cancels whatever was written after it, and the process lives on for
the next run. One that does not wind down within a grace period is killed, and
the next run resumes its conversation.

**The Definition is rendered around every run.** Before a run the daemon reads its
prelude from the sandbox, which reads the identity: the soul into a file the CLI
appends to its system prompt, the skills under the home's `.claude/skills`, the MCP servers into the
config the CLI is launched with, and memory into the directory its settings name.
After it, memory the CLI changed goes back to the identity, each write based on
the version it was made from. A new Definition version respawns the CLI on the
same conversation; `--system-prompt-snapshot off` is what lets the new soul and
servers reach a resumed one.

**The session's own tools load up front.** Core's tools, `ask_user` among them,
are served at the session's host and named `harness` with `alwaysLoad`; every
server the Definition names stays behind the CLI's tool search.

Two nested notions of "subagent" that must never be conflated:

|                               | a Dynamic Agents session | a Claude Code subagent        |
| ----------------------------- | ------------------------ | ----------------------------- |
| Durable                       | yes                      | no                            |
| Visible to the step agent     | yes                      | **no**                        |
| Cancellable by Dynamic Agents | yes                      | **no**                        |
| Bounded by                    | the step agent's run     | `CLAUDE_CODE_MAX_*`, advisory |

## The credential never enters the container

The container is an arbitrary-code-execution environment by design: `npm ci` runs
whatever `postinstall` a cloned repository ships, and the agent runs that
repository's own build and test commands. So nothing secret goes in it.

The CLI launches with `CREDENTIAL_PLACEHOLDER`, and the driver points it at
`ANTHROPIC_PLACEHOLDER_HOST` over plain HTTP. The sandbox intercepts that host
into its egress entrypoint on the **Worker** side, where `claudeCodeEgress`
sets the pool's lead as the Bearer, on its way to `api.anthropic.com`, and rotates
to the next credential when Anthropic says the current one's bucket is spent (see
below). Nothing in the container terminates TLS for Anthropic.

A `postinstall` that dumps its environment learns the placeholder and nothing
else. GitHub, as the deployment's account for a session that pushes its branch
and opens its pull request, is [`/repo-github`](../repo-github/)'s egress rule:
the same swap, for GitHub's hosts.

**Every other host is reached directly, unrestricted.** A curated list is
permanently wrong for a coding agent — `esbuild`, `swc` and `sharp` fetch prebuilt
binaries from release CDNs, Playwright downloads browsers from a third host,
corepack fetches package managers, and reading documentation is part of the job.
What that gives up is a bound on exfiltration: the container holds the checkout
and can send it anywhere. So the containment here is _"the container holds no
credential"_, and nothing more.

### The 5-hour and weekly limits: rotate, do not predict

A Claude subscription has a rolling 5-hour bucket and a weekly one. Neither is
readable, and an estimate of spend is the wrong instrument twice over: it is a
guess about a bucket nobody can see, and it only moves when a run _ends_ (usage is
learned from the terminal `result` event), so it is never a cap on spend at all —
only a gate on starting.

The egress sees Anthropic's actual response, which is the one place the bucket
announces itself, exactly, the moment it is empty. So the credential is a
**pool**:

```
429 (reset 4h out)  →  mark entry 0 spent until its reset
                    →  the lead becomes entry 1
                    →  return the 429 with `retry-after: 1`
                    →  Claude Code's own retry lands on entry 1
```

The `retry-after` rewrite is what turns the client's existing retry into the
rotation, and it is why nothing here buffers a request body. Left at the
upstream's value — four hours — the client would sleep inside the container
holding a turn open, which is a stall rather than a rotation.

Three behaviours are worth knowing before you rely on it:

- **A short `retry-after` is not exhaustion.** Under a minute is read as an
  ordinary slow-down and forwarded untouched. Rotating on a speed bump would
  retire a working credential for whatever window the header named, and with a
  small pool two of those would empty it.
- **A `401` retires an entry until the next session**, rather than until a
  reset — a revoked credential does not heal on a timer. A `403` retires
  nothing; `readRefusal` says why. The `401` is rewritten to a `429` on the way
  out, because a client does not retry a `401` and would otherwise fail the run
  on a credential the egress has already stopped using.
- **When every entry is spent**, a `429` names the earliest reset, so the run
  ends cleanly having said when to come back. When every entry is _rejected_ it
  is a `500` instead, because that one needs an operator and a `429` would hide
  it behind a retry loop.

**A mark lasts one run.** `ClaudeCodeSession` calls the pool's `admit()` as each
run's prelude is read, which forgets every mark, so that run's first model call
asks Anthropic again. A
plan upgrade, extra usage switched on, or an early reset makes a stored `resetAt`
wrong, and trusting it would refuse work Anthropic would serve, for hours. Asking
again costs one free `429` per credential that is still spent. The rest is in
`credentials.ts`.

The pool lives in the session sandbox, through `credentialHost`: each session
learns a rotation independently, which costs one wasted `429` per session per
rotation and saves a Durable Object class, a binding and an RPC on the rotation
path. The egress logs every `401`/`403`/`429` whole, headers and body, so a
refusal of any other shape arrives named.

## What a deployment provides

A session class, its egress entrypoint, and a step agent whose harness is the
sessions:

```ts
import { WorkerEntrypoint } from "cloudflare:workers";
import type { EgressRoute } from "agents/harness/container";
import { createToolServer } from "@dynamicagents/agents-core/mcp/server";
import {
  ClaudeCodeSession,
  claudeCodeEgress,
  claudeCodeHarness
} from "@dynamicagents/agents-plugins/claude-code";
import {
  DEFAULT_INSTALL_PLAN,
  sandboxEgress,
  sessionEgress,
  type SandboxObjectConfig
} from "@dynamicagents/agents-plugins/sandbox";

const RULES = [
  claudeCodeEgress(),
  sessionEgress({ toolServer: createToolServer() })
];

export class CoderSession extends ClaudeCodeSession<Env> {
  protected claudeCredentials() {
    return [this.env.CLAUDE_CODE_OAUTH_TOKEN_1].filter(Boolean);
  }

  protected sandboxConfig(): SandboxObjectConfig {
    return {
      label: "coder",
      adapter: "claude-code",
      instance: "standard-2",
      egress: {
        entrypoint: this.ctx.exports.SessionEgress,
        self: "CODER_SESSION",
        rules: RULES
      },
      installPlan: DEFAULT_INSTALL_PLAN
    };
  }

  protected override sessionConfig() {
    return {
      idleCompactMs: 30 * 60_000,
      compactInstructions: "Keep the plan."
    };
  }
}

export class SessionEgress extends WorkerEntrypoint<
  Env,
  { routes: readonly EgressRoute[] }
> {
  override fetch(request: Request) {
    return sandboxEgress(request, this.ctx.props.routes, this.env, RULES);
  }
}

class Coder extends StepAgent<Env> {
  protected harness() {
    return claudeCodeHarness({
      namespace: this.env.CODER_SESSION,
      // The binding the workflow names this agent by, and its name.
      identity: { binding: "CODER", name: this.name }
    });
  }
}
```

And an image whose daemon runs the driver, from
`@dynamicagents/agents-plugins/claude-code/daemon`, with the CLI installed at
`VERIFIED_CLAUDE_CODE_VERSION`:

```ts
// The image's daemon entry, bundled by the deployment.
serveSandboxDaemon({
  driver: claudeCodeDriver({ model: "opus", effort: "high" })
});
```

`idleCompactMs` compacts a conversation that has sat idle that long after a run,
with `compactInstructions` saying what to keep; the same instructions shape the
CLI's own compaction, through a `PreCompact` hook. Without it a conversation is
compacted only when the CLI decides to, or when the step agent asks. A `/compact`
a person sends is a run like any other; only the session's own compaction stays
out of the runs.

## How a session survives

**The CLI outlives its runs, and its conversation outlives the container.** The
daemon keeps each session's `.claude/projects` under its home and mirrors it to
the sandbox, with the conversation's id. A new container restores both, and the
next run resumes that conversation; a reattach to a running container, after the
sandbox was evicted, reopens nothing.

**Nothing streams.** The sandbox records what the container reports as it
arrives, numbered without gaps, and pushes it to the step agent with retries; the
step agent reads what it missed by number. A reset of either object costs one
read.

**A CLI that dies mid-run ends the run** `unanswered`, with the end of what it
wrote on stderr, and the next run resumes the conversation.

**Reclaiming a session keeps its runs.** The container and the CLI's conversation
go, and the next run starts a fresh conversation; the runs, their events and the
scope stay, so the event numbers never restart under the step agent. Memory is
the identity's, and survives either way.

**What the session says as it works is its run's transcript.** Text the model
writes on its way to a tool reaches the person; every tool call, its result and
each turn's start and end are a note with a **card** (`./cards.ts`): the tool,
what it acted on, its input and output folded beneath. A thinking block is a card
too, saying only how long it streamed, timed from its first `thinking_tokens`
line, and never what it said. The CLI's own subagents' lines stay out of it.

## Updating Claude Code

The egress and the stream parser are written against one CLI version's traffic,
and a newer CLI can change it. So the version is pinned:
`VERIFIED_CLAUDE_CODE_VERSION` (`./verified.ts`) is the one this package was last
checked against. A deployment's image pins the same version, and should check that
the two agree.

A newer version is verified by running this repo's `npm run probe:claude-code`,
which drives it through the driver, without a container. This repo's AGENTS.md
("Updating Claude Code") has the procedure. Under the placeholder base URL the CLI
makes no settings or policy reads and sends fewer betas than against
`api.anthropic.com` — the probe's capture records what it does send. The probe
can't see the container itself, so a deployment's own smoke test covers that after
it ships.

## The permission mode, and why it bypasses

`-p` is headless. There is no terminal, so nothing can answer a permission
prompt — and Claude Code's headless path does not wait for one, it **auto-denies**.

That makes the CLI's default mode unusable here, in a way that does not look like
a failure. `default` gates Write, Edit and every Bash command, so a session left
on it reads the repository perfectly, cannot change one byte of it, and reports
prose that reads like considered reluctance rather than a blocked tool. It exits
0, and the run is reported as completed. Each refused call arrives as a
`permission denied for <Tool>: …` progress note and the count lands in the
session's footer, so a run that did nothing says so somewhere.

So the mode is `bypassPermissions`, and the narrower modes are not
alternatives:

| mode                | what a session can do                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------ |
| `default`           | read only — everything else is auto-denied                                                             |
| `acceptEdits`       | edit files; `npm ci`, `git` and the test suite still denied                                            |
| `dontAsk`           | "deny if not pre-approved" — the default's behaviour, named                                            |
| `manual`            | documented by the CLI and unexercised here — whatever it would prompt for, headless denies             |
| `plan`              | reads and produces a plan, changing nothing, and waits for an approval nobody headless can give        |
| `auto`              | a model classifier rules on each call, spending the same subscription bucket the session is drawing on |
| `bypassPermissions` | the whole job                                                                                          |

What makes bypassing acceptable is not the flag being careful. It is that the
container has nothing left to protect: it holds no credential — the real one is
swapped in by the egress on the Worker side — and it already runs a cloned
repository's `postinstall` and its test suite, which is arbitrary code execution
by design. Gating the agent's own edits while those doors stand open costs the
agent its job and buys nothing. Containment is the credential swap.

## Costs

What drives the sizing here is not a spend cap, which this package deliberately
does not have, but how many sessions run at once, `effort`, and how long a
conversation runs before it is compacted.

**The harness prefix is ~18.7-27k cached tokens per invocation.** A ten-call
burst billed **twenty** raw input tokens against 187,130 cache reads. On anything
short the prefix is the bill, which is why a long-lived process that keeps its
cache warm between runs matters.

**A 5-hour session is worth roughly $10 of Opus-equivalent.** Usage draws the
interactive session bucket, so agent work competes with whoever is using Claude
Code at their desk — expect about one substantial session per window, per
credential in the pool. Rotation does not create allowance; it moves to the next
bucket when one runs out, and then stops cleanly.

**`effort` multiplies all of that.** The level is per turn, so it compounds over
a session rather than being paid once, and the client's own cost table is where
the multiple is legible: against `high`, which is what the frontier models
default to, Opus 5 prices `xhigh` at 1.6x and `max` at 1.7x. Set against a bucket
nobody can read, that is a choice about how many sessions a credential holds.
Depth is usually the right thing to buy here — a coding run that finishes is
worth more than two that half-finish — but it is bought, not free.

## What this deliberately does not do

- **No `--bare` and no `--settings` override.** A cloned repository's `CLAUDE.md`,
  skills and hooks are exactly the material that makes the agent good at that
  repository. The container already runs the repo's `postinstall` and its test
  suite, so suppressing `.claude/` closes one door while the others stand open by
  design — it costs the agent its context and buys nothing. Containment is the
  credential swap. A deployment's `env` cannot set `CLAUDE_CONFIG_DIR`: the
  daemon mirrors only each session's `.claude/projects`, so a moved one is a
  conversation a lost container cannot resume.
- **No claude.ai login flow, ever.** Credentials are BYO-paste from
  `claude setup-token`. Anthropic does not allow third-party developers to offer
  claude.ai login or subscription rate limits for their products.
- **No metering in the egress.** The bucket says when it is empty, and rotation
  acts on that. See above.
- **No `--max-turns`.** A ceiling on the outer session's turns bounds nothing
  the package can see: Claude Code's own subagent tree is invisible to the agent
  running the session and multiplies whatever the flag says. What it does instead
  is stop a long session mid-edit at a number picked without reference to the
  task, leaving a half-finished checkout that costs more to read than the turns
  saved. The step agent's run is the ceiling, and its abort stops the turn.

> A deployment-wide subscription token means one person's plan backs everyone
> using that deployment. That is fine for a single-operator fork and it is the
> shape Anthropic's terms target for multi-tenant. Per-human scoping is not
> expressible today.
