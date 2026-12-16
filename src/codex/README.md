# `@dynamicagents/agents-plugins/codex`

A core **harness** whose sessions are OpenAI's **Codex**: one context, one
[`/sandbox`](../sandbox/) container, one long-lived `codex app-server` that takes new
input while it works.

## The shape: a session sandbox per context

The same as [`/claude-code`](../claude-code/)'s: a step agent's `harness()` returns
`codexHarness(...)`, each context's session is a `CodexSession` sandbox, and the runs,
their events and the push to the step agent are core's. What differs is the CLI, which
speaks JSON-RPC over stdio rather than stream-json. The driver keeps one connection to
it per process (`./daemon/index.ts`).

**Every input is a turn.** An input is sent as `turn/start`. One sent while a turn runs
is folded into it, so a steer and a new turn are the same call and a steer can never
arrive too late. One sent while the answer streams makes Codex drop that answer and
restart the turn with both inputs, so the dropped text never reaches the person: text
and cards come from completed items only.

**Abort interrupts.** The running turn is interrupted, and an input already folded
into it stays in the conversation; one not yet sent is cancelled. The process lives on
for the next run.

**Agents the model starts run within the run.** Codex's sub-agents are on. Each runs
in a thread of its own, and an interrupt of the conversation's turn does not reach it,
so an abort interrupts them too, and a run that ends with one still working stops it
with a note naming it. Otherwise it would work outside any run, unrecorded, until the
idle stop killed it. An agent is the work of the run that last gave it some, so one a
later run gives a follow-up task works on it, while one that starts on its own is stopped.
Their own work stays out of the transcript; the conversation's cards say what each was
asked and what became of it.

**Codex asks nothing of the daemon.** `approval_policy` is `never`, which means Codex
runs every command without asking, not that it refuses: a policy that asks would hold
the run on a reply from the daemon, where no person is. The container and its egress
are the bound, as `/claude-code`'s `bypassPermissions` is. Any request the app-server
does send is declined at once.

## Asking the person

The model has two ways to ask, and either one is the run's ask, which the step agent
puts to the person at once. Each returns at once too, and the turn goes on.

- **Codex's own question tool** (`request_user_input_async`), on as Codex ships it.
  Its questions come back as a message carrying them, which the driver records as
  `ask_user` would. Two options or more are a choice, and the person may type an
  answer beside them; a single option is written into the question as a suggestion.
- **`ask_user`, from core's tool server**, which also asks for approval of an artifact
  and offers options with a description or an example. MCP tools are deferred in
  Codex, and the server's instructions are what names `ask_user` to the model.

Codex also offers the model a tool that messages the person mid-turn, and no setting
turns it off. Its message is said as text the moment it is sent, and is never the
run's answer or an ask; a reply arrives as the next input. Each is logged, so a
question asked that way shows up there. Codex's other question tool, in the deferred
`message_user` namespace, waits for a reply, and Codex refuses it outside Plan mode,
which a session never enters.

## The Definition, around every run

Before a run the driver writes `config.toml` into `$CODEX_HOME`, the session's
`.codex`: the model's provider, `[mcp_servers.harness]` at the session
host and each of the Definition's streamable HTTP servers, approved. An SSE server is
left out with a log line, since Codex has no SSE client. The skills go under
`$CODEX_HOME/skills`, beside Codex's own `.system` ones; Codex lists them by name and
path, and the model reads a skill's `SKILL.md` when it needs it.

**The soul is the thread's developer instructions**, and Codex keeps a thread's first
instructions when it resumes it: a new soul reaches it only through a compaction in a
new process. So a new Definition version respawns Codex on the same conversation and
compacts it before the run's input, with a note saying why. The run pays one
compaction per Definition change.

**A compaction waits for the turn it would end.** Codex compacts at once, interrupting
the running turn, so a `/compact` sent mid-run is held until the turn has answered.

**`compactInstructions`** follow Codex's own compaction prompt (`CODEX_COMPACT_PROMPT`),
which `compact_prompt` would otherwise replace.

**`codexEgress` asks for a 30-minute prompt cache**, the longest the Responses API keeps and one
Codex does not ask for itself, so a conversation idle for 25 minutes after a run is compacted while
the cache still holds it ([`../sandbox/README.md`](../sandbox/README.md)).

## Memory is Codex's own

With memory on, the driver renders the identity's memory into
`$CODEX_HOME/memories_v2` and turns Codex's memory feature on. Codex injects
`memory_summary.md` at a thread's start and after a compaction, and consolidates the
folder itself: a consolidation agent, with model calls of its own, rewrites
`MEMORY.md`, `memory_summary.md` and any skills of its own from the notes the model
writes under `extensions/ad_hoc/notes/`. A summary must start with the line `v1`:
consolidation rejects one that does not, and the next process consolidates again.

**What syncs is what Codex and the model write** (`memoryFiles` in the driver): the
summary, `MEMORY.md`, its inputs, its skills and the notes. Codex's machinery stays
with the session: its git baseline is mirrored with the conversation, so a new
container whose folder matches what Codex last consolidated starts no consolidation,
and one with something new starts one. Consolidation runs beside the runs, at a
process's start; what it writes goes back to the identity at the end of the run then
open, or at the start of the next, before the identity's memory is rendered over it.

## No credential enters the container

Codex's provider is the Responses API at `OPENAI_PLACEHOLDER_HOST`, over plain HTTP
and with no key (`API_PROVIDER` in the driver). The sandbox intercepts that host into
its egress entrypoint on the Worker side, where `codexEgress` forwards the call
through the Worker's `AI` binding to AI Gateway, which authenticates it with Unified
Billing or a key stored in the gateway. Each forwarded call carries `cf-aig-metadata`
naming its sandbox.

It forwards `v1/responses` and nothing else, which is all Codex asks a provider of
its own for; any other path is answered `404` and never sent.

**The rule and the provider are the seam.** A deployment whose model calls
authenticate some other way lists its own rule for `OPENAI_PLACEHOLDER_HOST` in place
of `codexEgress`, and passes the provider that rule expects to
`codexDriver({ provider })`: its `[model_providers]` table, any top-level settings,
and any files it needs under `CODEX_HOME`. The sandbox refuses two rules for one host.

## What a deployment provides

An `AI` binding in `wrangler.jsonc`, which the model calls go through, and a
gateway that can pay for them. Then a session class, its egress entrypoint, and a
step agent whose harness is the sessions:

```ts
import { WorkerEntrypoint } from "cloudflare:workers";
import type { EgressRoute } from "agents/harness/container";
import { createToolServer } from "@dynamicagents/agents-core/mcp/server";
import {
  CodexSession,
  codexEgress,
  codexHarness
} from "@dynamicagents/agents-plugins/codex";
import {
  DEFAULT_INSTALL_PLAN,
  sandboxEgress,
  sessionEgress,
  type SandboxObjectConfig
} from "@dynamicagents/agents-plugins/sandbox";

const RULES = [
  codexEgress(),
  sessionEgress({ toolServer: createToolServer() })
];

export class CoderSession extends CodexSession<Env> {
  protected sandboxConfig(): SandboxObjectConfig {
    return {
      label: "coder",
      adapter: "codex",
      instance: "standard-2",
      egress: {
        entrypoint: this.ctx.exports.SessionEgress,
        self: "CODER_SESSION",
        rules: RULES
      },
      installPlan: DEFAULT_INSTALL_PLAN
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
    return codexHarness({
      namespace: this.env.CODER_SESSION,
      identity: { binding: "CODER", name: this.name }
    });
  }
}
```

`codexEgress({ gateway })` names the gateway; it is `"default"` when omitted, as it
is for core's own models. And an image whose daemon runs the driver, from
`@dynamicagents/agents-plugins/codex/daemon`, with `@openai/codex` installed at
`VERIFIED_CODEX_VERSION`:

```ts
// The image's daemon entry, bundled by the deployment. CODEX_MODEL is the
// deployment's own: a model its gateway serves.
serveSandboxDaemon({
  driver: codexDriver({ id: "codex", model: CODEX_MODEL, effort: "high" })
});
```

**Name the model.** Unset, Codex asks for its own default, which can be a model the
API does not serve yet, and Unified Billing refuses one it does not serve (error
2049).

A deployment's `env` for the driver cannot set `CODEX_HOME`: the daemon mirrors only
the conversations and the memory baseline under the session's own.

**Codex's plugins are off.** With them on it syncs a marketplace OpenAI curates, from
ChatGPT's backend and GitHub, and offers what it installs; what the model is offered
beyond Codex's own tools is the Definition's.

## How a session survives

**The conversation outlives the container.** The daemon mirrors each session's
`.codex/sessions`, which is all Codex needs to resume a thread, and the thread's id
with the Definition version its soul was applied with. A new container restores them
and resumes. A thread Codex cannot resume is started anew in the same run, with a note
saying so.

**A process that dies mid-run ends the run** `unanswered`, and the next run resumes
the conversation.

## Updating Codex

The driver and the egress are written against one Codex version's app-server and
traffic, so the version is pinned: `VERIFIED_CODEX_VERSION` (`./verified.ts`), which
a deployment's image installs. A newer version is verified by this repo's
`npm run probe:codex`; AGENTS.md ("Updating Codex") has the procedure.
