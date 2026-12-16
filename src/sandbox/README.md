# `@dynamicagents/agents-plugins/sandbox`

A container whose own disk is the checkout, driven from a Durable Object through `agents`'
`ContainerHarness`.

The object holds the durable record: the harness's operations and what each CLI keeps to resume
its conversation. It **dials** the daemon in the container, and the container never dials back. The
checkout never crosses into the object; inspecting it means asking the container. A container is
disposable: it stops when idle, and the next start begins from a snapshot of its disk.

So a reset of the object touches none of what the container is doing. The container keeps running,
and the object reattaches and replays what it missed. A container that dies loses only its
processes: the next one restores each session's state and resumes its conversation.

A sandbox is one of two kinds. A **checkout sandbox**, per caller and repository, is a disk and a
shell for other plugins' tools (`/computer`, `/repo-github`). A **session sandbox**, per identity and
context, runs one agent CLI as a core harness session ([A session sandbox](#a-session-sandbox)).

## What `ContainerHarness` does not do, and how this closes it

The harness is imported, not forked. What it lacks is closed from outside it, and each gap below is
one a spec here pins (`object.spec.ts`), over the real harness and the real daemon core:

| the harness…                                                                 | so the sandbox…                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| re-arms the container's inactivity timeout only in its lifecycle's `onStart` | starts the lifecycle in the constructor, so no RPC reaches the container without it. A wake that skipped it was measured stopping the container within seconds.                                                                                                                                        |
| starts a container only for a prompt                                         | keeps the root session as a **control session** that the daemon answers without a CLI. `ensureRunning()` is a `control:wake` prompt on it.                                                                                                                                                             |
| takes adapter options once per harness                                       | has the daemon pull each run's Definition and memory from the sandbox, over the session's own host ([`session/egress.ts`](./session/egress.ts)), so neither is stored with the operation.                                                                                                              |
| keeps operations, and no run above them                                      | runs core's run ledger over them in a session sandbox, the harness's listener moving it in the same turn the frame commits                                                                                                                                                                             |
| intercepts egress over HTTP only                                             | intercepts its rules' `https` hosts itself once per container, trusts the CA the runtime mounts after that call, and only then writes [`EGRESS_READY`](./constants.ts) with the container's runtime id. A CLI turn waits for that marker, and the alarm checks for new containers while a run is open. |
| snapshots a container only when it stops it                                  | `checkpoint()` snapshots now and writes the harness's own record, so that is the next start. `seedFrom()` starts another sandbox of the class from it.                                                                                                                                                 |
| stops with no hook                                                           | the sandbox's own idle stop **backs up every checkout to R2** (`DirectoryBackup`), then stops. A start on a new image, which drops the snapshot, restores each checkout from its backup.                                                                                                               |
| settles an abort before the CLI has left                                     | ends the run there, and drops what the CLI sends for it afterwards; the session adapter interrupts the CLI and the next run waits for it to wind down                                                                                                                                                  |

## The object

```ts
import {
  DEFAULT_INSTALL_PLAN,
  SandboxObjectBase,
  type SandboxObjectConfig
} from "@dynamicagents/agents-plugins/sandbox";
import { CODING_EGRESS } from "./egress";

export class CodingSandbox extends SandboxObjectBase<Env> {
  protected sandboxConfig(): SandboxObjectConfig {
    return {
      label: "coding-sandbox",
      adapter: "claude-code", // the driver id the image's daemon serves
      instance: { vcpu: 2, memoryMib: 6144, diskMb: 8000 },
      egress: {
        entrypoint: this.ctx.exports.CodingEgress,
        self: "CODING_SANDBOX",
        rules: CODING_EGRESS
      },
      installPlan: { ...DEFAULT_INSTALL_PLAN, overrides: {} },
      backups: {
        binding: "SANDBOX_BACKUPS",
        prefix: "coding/",
        gateway: this.ctx.exports.DirectoryBackupGateway
      }
    };
  }
}
```

Address a sandbox by **name** only (`getByName`/`idFromName`): `agents`' `Lifecycle` cannot start
without `ctx.id.name`.

The RPCs:

- `ensureRunning`, `exec` (always as the agent, through `setpriv` with no capabilities), and the file
  RPCs over `@cloudflare/sandbox`'s `Files`, confined to `/workspace`;
- `checkpoint`, `snapshotRecord`, `seedFrom`, `release`;
- `noteCheckout`, `checkoutDir` (which starts no container and marks no use), `startInstall`,
  `advisories`, `reclaimIfIdle`;
- `debug`, which exists only when `debugSecretBinding` names a secret.

A subclass also has `execAs(user, argv)`: a command as another unprivileged user the image creates,
never root and never the agent, for work whose files and processes the agent's own must not reach.
A process of the agent's cannot read that user's private files or its environment, or trace it.

An install that finishes leaves the fingerprint of what it installed beside the checkout's mark, on
the container's disk. `startInstall` on a checkout whose `node_modules` that fingerprint still
describes installs nothing — a fetch that moved no dependency, or a tree a snapshot or a seed
brought.

A caller's sandbox for a repository is `sandboxName(callerKey, repo)`. A parent hands a sub-agent
its sandbox under `SANDBOX_RUNTIME_KEY` in what its `prepare` returns, and everything that reaches
a sandbox for a sub-agent reads it from there. `sandboxExec` is the shell other plugins take —
`/repo-github`'s `exec`, `/scratch`'s — and runs each command as the agent, under `bash` and
`timeout`.

## A session sandbox

`HarnessSessionObject` is a sandbox that is one context's core `HarnessSession`: a deployment
subclasses it, or a CLI's own subclass of it such as `/claude-code`'s `ClaudeCodeSession`, and its
step agent's `harness()` returns `sandboxHarness({ kind, namespace, identity })`, which reaches each
context's sandbox by `sessionSandboxName(identity, contextId)`, `identity` being the step agent's
binding and name. `kind` names the CLI, such as `/claude-code`'s `claude-code`, and core keeps an
identity on the first kind that serves it ("An agent stays on its harness", in core's README).
Its RPCs are the session's: `submit`,
`abort`, `ask`, `events` and `compact`; and what its container reaches through `sessionEgress`:
`runPrelude`, `commitMemory`, `toolScope` and `readSessionFile`.

**The ledger is core's.** Runs, their events and the push to the identity are `SessionRuns` and
`SessionEventOutbox` from `@dynamicagents/agents-core/harness`, on the object's SQLite. Every input
goes to the container as an operation of the same id, delivered to steer: the daemon folds one that
arrives while a run works into it, and the session adapter writes it to the CLI's stdin. A wake every
few seconds while a run is open delivers again and settles what a crash got between.

**The scope is the object's.** The first submit records the context and the identity, and is refused
unless the object's own name is that context's session for that identity. Core's tools, the prelude
and memory the container reaches through `sessionEgress` are then that scope, by which sandbox the
request came from, never by anything the request says. `sessionEgress` takes core's tool server
(`createToolServer()` from `@dynamicagents/agents-core/mcp/server`), and answers on
[`SESSION_HOST`](./constants.ts).

**Reclaiming keeps the ledger.** `reclaimIfIdle` drops the container and the CLI's conversation, and
keeps the runs, their events and the scope: the event numbers never restart under the identity's
cursor. The next run starts a fresh conversation. A session reclaims itself a week after its last
use, so a deployment keeps no list of sessions to sweep.

**An idle conversation compacts before its prompt cache lapses**: five minutes before, by the
lifetime each CLI's session class declares (`promptCacheMs`), counted from the CLI's last model call.
The compaction then reads the conversation cached, and the next run starts on a short one rather
than paying for the whole of it uncached. A run that ends after its cache lapsed, such as one aborted
in a long tool call, sets none. Claude Code is told to ask for an hour, so it compacts 55 minutes after a run; the
Responses API keeps a cache for 30 minutes at most, so Codex compacts at 25.

`sessionConfig()` says what a compaction keeps; `beforeRun()` runs as each run's prelude is read.

## Egress

The container holds placeholders only. Each host it may reach is declared by the plugin that needs
it, as a `SandboxEgressRule`:

- `http`: placeholder hosts, intercepted over plain HTTP, so nothing in the container terminates TLS;
- `https`: real hosts, for a client that cannot be pointed elsewhere or whose URLs other tools read back (git's remotes), with the runtime's CA trusted;
- `env`: the placeholders and base URLs its processes need, given to every `exec` and to the CLI;
- `handle`: on the Worker side, forwards the request, with the placeholder dropped or swapped for what the upstream authenticates with.

`/sandbox` names no host. A consumer lists a class's rules once, and both the class's config and
its egress entrypoint read that list:

```ts
// egress.ts — each rule from the plugin that needs its hosts:
// `/repo-github`'s `githubSandboxEgress`, for one.
export const CODING_EGRESS: readonly SandboxEgressRule[] = [/* … */];

export class CodingEgress extends WorkerEntrypoint<
  Env,
  { routes: EgressRoute[] }
> {
  fetch(request: Request) {
    return sandboxEgress(
      request,
      this.ctx.props.routes,
      this.env,
      CODING_EGRESS
    );
  }
}
```

A host two rules declare, or an `env` key two rules set, fails the sandbox's construction. An
intercepted request runs in the entrypoint, a stateless Worker invocation, so the sandbox object is
not on its path. A handler that keeps state in the sandbox reaches it with `call.sandbox()`, by the
name it was reached by and the binding `egress.self` names; `call.sandboxName` is that name, as
`<binding>/<name>`.

## The image

The daemon is `@dynamicagents/agents-plugins/sandbox/daemon`, which is Node-only. A consumer bundles it
with a CLI's driver from its own `node_modules`, so the daemon and the object speak one `agents`
version:

```ts
import { serveSandboxDaemon } from "@dynamicagents/agents-plugins/sandbox/daemon";
import { claudeCodeDriver } from "@dynamicagents/agents-plugins/claude-code/daemon";

await serveSandboxDaemon({ driver: claudeCodeDriver() });
```

The driver is what is particular to one CLI: its command line, how it renders a Definition into a
home, which of its memory files the identity keeps, and the connection it holds with each process. A
connection turns a run's inputs, compactions and interrupts into what the process reads, and what the
process writes into signals: a line started or finished, text, a card, a question asked through a
tool of the CLI's own, which the object records as the run's ask, the answer, the conversation's
id. It may keep state, so a protocol with a handshake or ids of its own (`/codex`'s JSON-RPC) fits as
well as one of plain lines (`/claude-code`'s stream-json). The session adapter
([`daemon/session-adapter.ts`](./daemon/session-adapter.ts)) runs it: one process per session, kept
between runs, with the state directories the driver names mirrored to the object. A connection that
cannot go on kills its process, and a process that never named its conversation is replaced at the
next run, so neither holds the session.

The image provides:

- the user `agent` (uid and gid `10001`, home `/home/agent`), owning `/workspace`;
- `setpriv` (util-linux), `timeout` and an `env` that takes `-C` (coreutils), `git`, and `update-ca-certificates`;
- `/usr/local/bin/sandbox-shim`, from `cloudflare/sandbox`'s donor image, for `Files` and `DirectoryBackup`;
- `/etc/da/skel`, root-owned, which every session's home starts as. It may be empty.

The daemon runs as `agent`, holding one capability, `net_bind_service`, and refuses to start
otherwise:

```dockerfile
ENTRYPOINT ["setpriv", "--reuid=10001", "--regid=10001", "--init-groups", \
  "--inh-caps=-all,+net_bind_service", "--ambient-caps=+net_bind_service", \
  "--bounding-set=-all,+net_bind_service", "node", "/opt/da/daemon.mjs"]
```

It launches the CLI without that capability. The capability grants nothing here; it is there so
Linux refuses agent processes the daemon's `/proc/<pid>/environ` and `mem`, where the harness's
token is. As root, the daemon would instead have the harness chown each session home, and chown
follows a symlink the agent left there to the file it names. Each session's home lives under
`/home/agent/.harness/sessions`, which the agent owns. A session's CLI keeps its conversation there,
and the daemon mirrors it, so a lost container can resume it.

## `wrangler.jsonc`

```jsonc
{
  "durable_objects": {
    "bindings": [{ "name": "CODING_SANDBOX", "class_name": "CodingSandbox" }]
  },
  "containers": [
    {
      "class_name": "CodingSandbox",
      "scheduling_policy": "durable_object",
      "images": { "app": { "dockerfile": "./Dockerfile" } }
    }
  ],
  "r2_buckets": [
    { "binding": "SANDBOX_BACKUPS", "bucket_name": "my-sandbox-backups" }
  ]
}
```

The Worker entry exports the egress entrypoint and `DirectoryBackupGateway`, so both exist on
`ctx.exports`.

## What a snapshot is

A container snapshot is the writable root filesystem: the checkout and `node_modules`, with no
memory and no processes. It restores only onto the image it was taken on. Measured on a 1.8 GB
checkout:

|                                       | time       |
| ------------------------------------- | ---------- |
| first snapshot                        | about 27 s |
| restore                               | 2–3 s      |
| later snapshot (an incremental delta) | about 5 s  |

A `DirectoryBackup` is a directory as tar+zstd in R2, and restores onto any image. Its gateway needs
only the R2 binding.
