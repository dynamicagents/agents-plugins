# AGENTS.md — working in `@dynamicagents/agents-plugins`

`README.md` covers what a plugin is, which file you edit, how to write one and
how to test it. This file holds the conventions that are not about any one
plugin.

**Read this with the workspace's `AGENTS.md`.** This file is what is specific to
plugins. The rules that span the train live one level up, in
[`dev-agents`](https://github.com/dynamicagents/dev-agents/blob/main/AGENTS.md),
the workspace these repositories are submodules of: where a change goes, how a
release reaches npm, how a pull request and an issue are handled, and the house
rules for prose and comments. Consult it as the general reference rather than
assuming this file is all of it, because a session started inside this repository
may never be shown it: each submodule is its own repository root.

---

## Comments

This repo comments heavily, and that is deliberate: a lot of what is here was
expensive to learn and invisible in the code. The cost is that comments rot, so
they are held to the same bar as the code.

A comment states a **constraint, a measurement, or a coupling** — something that
changes a decision. Not what changed, not when, not what a previous version said;
`git log` owns that. In particular:

- **No changelog.** "This used to…", "removed in 0.8.2", "the design plan called
  for…", "this is not a reversal of…" are all history. Write the rule that
  survives it. A measurement is worth keeping; the date it was taken is not.
- **No package versions or dates** in prose. They are stale on the next bump and
  nothing checks them.
- **One home per fact.** Put the explanation in the file somebody edits when they
  change that behaviour, and a pointer everywhere else — comments here have
  `{@link file://../path/to.ts Name}` for exactly this. Four copies of the same
  paragraph in four files do not stay in step: they diverge, and then the reader
  cannot tell which one is current. This applies across the publish train too: a
  rule core enforces is explained in core, and pointed at from here.
- **No counts.** "the nine plugins", "the four families below", plugin counts,
  spec counts. Every one of these was wrong within a release. Name the thing, not
  how many there are.
- **Cross-file references name a real path**, and a path in a comment is
  checkable — so `check` checks it, through `npm run verify:references`. That is
  the checker from the `@dynamicagents/devkit` devDependency, whose README is
  where what it reads is explained; this package
  scans what the `references` section of `devkit.config.mjs` says and allows
  what it lists, each entry with its reason. Both classes are covered now, a
  relative reference and one from the repository root, so a path in a README
  example of a consumer's layout needs an entry rather than passing unseen. A
  path into another repo of the train is not checkable from a consumer's
  checkout: name the module in prose instead of writing a path that resolves
  only in a full workspace.

If a comment is longer than the code it explains, ask what decision it is
protecting. Usually one paragraph of that is doing the work.

---

## Publishing

**Development lands on `main`, and a release is a PR that bumps the version.** npm is
the released line, not a branch: a merge without a bump ships nothing, so changes
batch on `main` until someone decides to release them, and a bump is a deliberate act
rather than something that rides every merge.

A version bump reaching `main` is what ships it: on the first green Test run for
a commit carrying that version, `.github/workflows/release.yml` calls the train's
release protocol, which publishes it to npm over OIDC and only then cuts the tag.
The bump is the decision to ship. The protocol is dev-agents'
`.github/workflows/npm-release.yml`, and its comments hold the rest.

Core ships first. A version here whose peer range admits a core that is not yet
on the registry is one nobody can install.

**A minor is for a break a consumer's build cannot see**, and everything else is a patch, a
break the build names included; the line is the `releases` skill's, installed in the
workspace. Here that makes a minor of a core floor raised onto a newer core minor, a
tool's name or input the model already calls (a deployment's prompts name tools, and
nothing compiles a prompt), and a secret, binding or env var a plugin reads. A core minor
this package runs on unchanged is admitted by raising the core range's ceiling past it and
keeping its floor, in a patch; the floor goes up only when a change here needs the new minor.

**The core references say different things, and both are load-bearing.** The
`peerDependency` stays a semver range, because that is the only one a published
consumer installs against — a git ref there would name a moving branch in somebody
else's `node_modules`. The `devDependency` is what this repo builds and tests
against, and it is the published core, so what ships was tested against a core a
consumer can install.

A change here that needs core work not yet published may point the devDependency at
core's `main` by git ref for as long as it needs to, which is how a core change is
exercised here before it is released. That ref installs only because core's `prepare`
builds and because `allowScripts` in `package.json` lists core, which is what lets npm
run that `prepare` — drop either and every core subpath resolves to a missing file.
The release PR puts the devDependency back on a range and drops the `allowScripts`
entry, and Release refuses to publish while any dependency still names a git ref. The
workspace AGENTS.md has the why.

`verify:peer-ranges` still holds that range honest: it reads the **installed** copy,
and a git-installed core reports its real version. What it cannot see is that core's
unreleased `main` still carries the last released version number, so while a git ref
is in place the installed core is that version plus whatever has landed since. That
is the cost of batching releases, and it is why the range is checked against the tree
rather than against the manifest.

---

## The GitHub MCP route

`/repo-github` reads GitHub through its **hosted MCP server**, from the Worker, with the
deployment's token as `Authorization: Bearer`. The transport is not here:
`@dynamicagents/agents-core/mcp` holds it, over the official `@modelcontextprotocol/client`,
and core is where the protocol decisions are explained. `src/repo-github/mcp.ts` is the
policy that is GitHub's, and two things in it are policy rather than configuration:

- **`GITHUB_MCP_TOOLS` is an allowlist**, sent as `X-MCP-Tools`. Adding a name to it
  is a code change somebody reads, which is the point — a host that could widen it
  could hand the token to a tool nobody reviewed.
- **`GITHUB_MCP_URL` is the read-only endpoint.** Both caps, not either: the list is
  the narrow bound and the path is the one that still holds if the list is edited
  carelessly.

Both are named for the provider rather than for the protocol, because the protocol's
own surface is core's and a bare `MCP_TOOLS` here would not say whose policy it is.

`pull_request_review_write` is the absence worth knowing about. It is the only tool
that resolves a review thread, and the same name submits a review with `APPROVE`, so
taking thread resolution would mean taking self-approval. Nothing needs it — a
revising Claude Code session answers and resolves its own threads with `gh` inside
its container. `repo_pr_thread_reply` keeps this package's own GraphQL mutations for
the hosts that do want the tool.

**github.com only.** There is no `apiBase`: Enterprise Server has no hosted MCP
server to point at, and half this plugin on one host and half on another is worse
than not supporting it. `allowedHosts` still bounds _cloning_, which is generic git.

```bash
npm run probe:github-mcp              # check the server against what mcp.ts assumes
npm run probe:github-mcp -- --record  # and rewrite test/fixtures/github-mcp.json
```

It needs `GITHUB_TOKEN` and a pull request in `GITHUB_MCP_PROBE_PR`
(`OWNER/REPO#NUMBER`); it sends the token only to the endpoint `mcp.ts` names and
never prints it. **It mutates nothing, including when a restriction turns out not to
hold**: the legs that test the allowlist and the read-only path name a read and an
issue number the repository cannot have, so a failure is reported rather than
exercised. Point it at a real pull request without hesitating.

The specs run against the fixture offline, so the fixture is what makes a render
trustworthy — and until somebody has run the probe with `--record`, that file is
**derived from the server's published output types rather than observed**, which its
own header says. Re-record rather than editing it by hand: `--record` replaces every
value in it with that pull request's, which is why a spec asserting a _value_ states
it as an override and only the shape tests read from the file.

---

## Why `vitest` stays a major behind

**This suite passing on the newest vitest is not the test.** It runs through the
Cloudflare Workers pool, as core's and coding-agents' do, and on vitest 5 that pool
crashes workerd mid-run, so the test file it was running goes unreported.

**What this suite does under that crash is measured rather than assumed.** Run on
the vitest 5 line against a copy of this repository, it lost no worker to the crash,
with the module cache cold, warm and disabled, while core's and coding-agents' suites
lost files in the same run. What held this package back was a different failure,
since fixed upstream: the spec here that uses a `vi.mock` factory,
`src/browser/index.spec.ts`, did not import at all, failing with
`asyncLocalStorage.disable() is not implemented`. That is
[`cloudflare/workers-sdk#16668`](https://github.com/cloudflare/workers-sdk/issues/16668),
fixed by [`#16699`](https://github.com/cloudflare/workers-sdk/pull/16699), which
names the `@cloudflare/vitest-plugin` release that carries it; the runs and the
versions they were taken on are in
[`#124`](https://github.com/dynamicagents/agents-plugins/issues/124). Read both as a record
of those runs rather than a promise about a release nobody has run. What they settle
is narrow and worth having: this suite is not the thing holding the pin.

**The pin is still not this suite's to lift.** core's `AGENTS.md` is the home of
that ceiling and of what to re-check before lifting it, and core's `vitest` peer
range bounds it for whatever release carries that range. Lift it here only in the
round that lifts it there.

---

## Updating Claude Code

The `claude-code` plugin's sandbox egress (`src/claude-code/egress.ts`) and
stream parser (`src/claude-code/events.ts`) are written against one CLI version's traffic:
its auth header, its `anthropic-beta` list, the endpoints it calls, the fields of its
`stream-json` lines. A newer CLI can move any of it, and a deployment would find out
only in a running container. So the version is pinned. `VERIFIED_CLAUDE_CODE_VERSION`
(`src/claude-code/verified.ts`) is the one this package was last checked against, and
a deployment's image pins the same one. It moves only after the probe passes on the
new version, and the workspace's weekly dependency round runs it.

```bash
npm run probe:claude-code                  # the registry's latest; stops if already verified
npm run probe:claude-code -- <version>     # a version, or any dist-tag
npm run probe:claude-code -- --record      # and make it the verified version
npm run probe:claude-code -- --live        # through AI Gateway to the real API
npm run probe:claude-code -- --keep        # keep the temporary directory
```

**What it runs.** It stands in for a session sandbox. The CLI is installed into a
temporary directory, never over the machine's own `claude`, and run by the real
`sessionAdapter` and `claudeCodeDriver`, as an image's daemon runs them: one
long-lived process per session, with the run's Definition rendered into the session's
home and read by the driver's own parser. A stand-in for the session host serves the
prelude, takes the memory writes and answers the session's tools. The CLI's traffic
goes to the placeholder hosts over plain HTTP, through a local proxy standing in for
the platform's interception, so every request to Anthropic goes through the real
`sandboxEgress` and `claudeCodeEgress`, and on through a fake `AI` binding to a fake
Anthropic, or with `--live` through AI Gateway to the real API.

Offline, one session runs: a plain run; an input steered in while a tool runs; one
sent while the answer streams; an abort with an input queued behind it; a new
Definition version, which respawns the CLI on the same conversation; and `/compact`.
The session then opens again on an empty disk from what the adapter kept, as in a new
container, and resumes; and a session whose conversation is gone must make no model
call. `--live` runs the plain run, the new version, the new container and the missing
conversation, since the rest is scripted by the fake. Its client's own startup
requests are expected; `/v1/messages` is what the missing conversation must not reach.

**It fails when:**

- a `stream-json` line does not parse;
- a run does not end `done` with the fake's reply, or ends before every line it wrote
  is `completed` or `cancelled`;
- a result's usage, turns, duration or cost do not read back. The fake reports a
  distinct count for each field, because the parser reads a renamed field as zero
  rather than failing;
- the session's own tools are searched for rather than offered, or the soul or memory
  is not sent;
- an input sent while a tool runs is not folded into that turn, or one sent while the
  answer streams does not run as a turn of its own inside the same run;
- an abort does not end the turn, cancel the input queued behind it and leave the CLI
  running;
- a new Definition version does not respawn the CLI with `--resume` on the same
  conversation and send the new soul;
- `/compact` does not run on the same process with the instructions the `PreCompact`
  hook prints;
- a new container does not restore the conversation and resume it;
- a resume of a conversation that is gone does not end the run saying why, or spends a
  model call doing it;
- a model call does not reach the gateway at Anthropic's path;
- a forwarded request still carries the placeholder, an `x-api-key` or an
  `authorization`, or does not name its sandbox in `cf-aig-metadata`.

**What changed is reported, not failed.** The run is compared with the verified
version's capture: each endpoint's header values, with `anthropic-beta` split into its
flags, endpoints added or gone, and each kind of line's fields. The report also lists
what the fake answered with a 404, what the egress did not forward, and any host
outside Anthropic the proxy refused.
That is what a reviewer reads before taking the bump, so it goes in the PR.

**The capture** is `test/fixtures/claude-code-probe-capture.json`: the verified
version's requests and its runs' lines, and what the fake answered them with. Header
values that vary by machine or run are recorded as `*`, and temporary paths are taken
out of the lines. `egress.spec.ts` and `events.spec.ts` read it, so `npm test`
checks the egress and the parser against what the verified version actually sends and
prints. The probe writes it and prettier skips it; do not edit it by hand. It is not a
VCR cassette: a cassette holds what a Worker's `fetch` gets back, and this holds what a
CLI we do not write sends and prints.

**`--record`** writes the capture and `verified.ts` together, and a spec fails when
their versions differ. It takes only a passing, offline run: a live run's traffic
depends on the gateway it ran on.

**`--live`** forwards to AI Gateway's REST endpoint for the gateway named by
`AI_GATEWAY` (`default` when unset) on `CLOUDFLARE_ACCOUNT_ID`, authorized by
`AI_GATEWAY_TOKEN`, so the gateway pays as it would in a deployment. The probe reads
the token from the environment and never prints it.

**A bump is:**

1. `npm run probe:claude-code` passes;
2. the same run with `--record`, then `npm test` against the new capture;
3. both files committed in the round's PR, with the report of what changed;
4. once that is on `main`, a deployment that pins the image (Looping-AI/coding-agents
   does) moves its pin, and its `npm run check` fails until the two agree.

If the probe fails, the pin stays where it is and the round says which check failed.

**What it cannot see** is the container itself: the agent user, the platform's
interception of the placeholder hosts, the daemon's own `fetch` to the session host,
and the `AI` binding's own `fetch`. A deployment's smoke test covers those after it
ships.

It needs `npm` on the PATH, and no credential unless `--live`. It imports the package
from `dist/`, so the npm script builds first.

## Updating Codex

The `codex` plugin's driver (`src/codex/daemon/index.ts`) and egress rule
(`src/codex/egress.ts`) are written against one Codex version's app-server and
traffic: its JSON-RPC methods and items, the configuration keys it honours, the tools
it offers the model, the backend paths it calls. So the version is pinned the same way:
`VERIFIED_CODEX_VERSION` (`src/codex/verified.ts`), which a deployment's image installs,
moves only after `probe:codex` passes on the new version, in the weekly dependency round.

```bash
npm run probe:codex                  # the registry's latest; stops if already verified
npm run probe:codex -- <version>     # a version, or any dist-tag
npm run probe:codex -- --record      # and make it the verified version
npm run probe:codex -- --live        # through AI Gateway to the real API
npm run probe:codex -- --keep        # keep the temporary directory, its requests and lines
```

**What it runs** is what `probe:claude-code` runs, with Codex: the real `sessionAdapter`,
`codexDriver` and `codexEgress`, over a local proxy, through a fake `AI` binding to a
fake Responses API, or with `--live` through AI Gateway to the real one, as
`probe:claude-code`'s `--live` does.

Offline, one session runs: a plain run; an input steered in while a tool runs; one sent
while the answer streams; an abort with an input folded into the turn; a message Codex
sends the person mid-turn, and a question its own tool asks; a request to remember,
whose note syncs; an agent the model starts and leaves working, and one it starts
before an abort; a new Definition version; and `/compact`. The session then moves to a
new container twice, the second time with nothing new for Codex's memory, and a session
whose conversation is gone starts anew.
`--live` runs the plain run, the new version, the new container and the missing
conversation, on the model `CODEX_MODEL` names, as a deployment names one: Codex's own
default can be a model the gateway does not serve.

**It fails when:**

- a line is not JSON-RPC, or a run does not end with the fake's reply;
- the soul, the memory summary, a skill or the session's own tools do not reach the
  model, or Codex's own question tool or its agents are not offered;
- a steer is not folded into the running turn, an answer being streamed survives an
  input sent meanwhile, or an abort does not end the turn and leave Codex running and
  idle;
- a message Codex sends the person mid-turn does not reach them as text, or becomes the
  answer;
- a question Codex's own tool asks is not the run's ask, or is said as text;
- a note the model writes does not reach the identity, or Codex's own files do;
- an agent left working at the end of a run, or at an abort, is not stopped;
- a new Definition version does not respawn Codex on the same conversation and compact
  it so the new soul is sent, or a compaction does not carry Codex's prompt and the
  deployment's instructions;
- a new container does not resume the conversation, Codex does not consolidate memory it
  has not seen, or it consolidates memory it has;
- a conversation Codex cannot resume is not started anew with a note;
- a request is forwarded anywhere but the gateway's `v1/responses`, carries an
  `authorization` or an `x-api-key`, or does not name its sandbox in
  `cf-aig-metadata`;
- Codex reports a configuration key the driver writes as unknown.

**What changed is reported, not failed**, as for Claude Code: each endpoint's headers,
each kind of line's fields and each item type, and the tools the model is offered,
against the verified version's capture. The report also lists what the egress did not
forward. It goes in the PR.

**The capture** is `test/fixtures/codex-probe-capture.json`, written with
`verified.ts` by `--record` and read by `src/codex/daemon/index.spec.ts`. The probe
writes it; do not edit it by hand.

**A bump is** the same four steps as Claude Code's, with `probe:codex`.

**What it cannot see** is the container: the agent user, the platform's interception,
how Codex sandboxes its own memory agent on Linux, and the `AI` binding's own `fetch`.
How the real API answers what the egress forwards is `--live`'s, and spends the
gateway's credit.

---

## Copilot reviews a pull request once

Opening a pull request ready for review gets it one Copilot review, requested
automatically, and that is the only one it gets. A push asks for nothing, and a
second review happens only when a person requests one by hand.

So **never wait for a second review**: once Copilot's review has landed, answer
it and hand over, because polling for another waits on something that will not
come. Never request one either, since every review is billed. The workspace's
AGENTS.md, under "Pull requests", has how to tell a review has landed and how to
answer it.
