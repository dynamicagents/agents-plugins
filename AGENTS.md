# AGENTS.md — working in `@dynamicagents/agents-plugins`

`README.md` covers what a plugin is, which file you edit, how to write one and
how to test it. This file holds the conventions that are not about any one
plugin.

Every plugin here is a `think` plugin, written against the plugin contract in
[`agents-harnesses`](https://github.com/dynamicagents/agents-harnesses)' `/think`.
The harnesses, and the sandbox a CLI harness runs in, are that package's too:
`/computer` and `/repo-github` reach a sandbox through its `/sandbox/client`,
and lint refuses the `/sandbox` barrel in `src/`, which would load the object
into every bundle holding their tools. `/repo-github/egress` is the one subpath
that is not a plugin: GitHub's egress rule alone, for a CLI harness's container.
It reaches nothing outside its own directory, which is what keeps Think out of
that container's bundle, so nothing in it may import the plugin's files.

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

Core ships first, then agents-harnesses, then this package. A version here whose
peer range admits a core or a harnesses that is not yet on the registry is one
nobody can install.

**A minor is for a break a consumer's build cannot see**, and everything else is a patch, a
break the build names included; the line is the `releases` skill's, installed in the
workspace. Here that makes a minor of a core or harnesses floor raised onto a newer
minor, a tool's name or input the model already calls (a deployment's prompts name
tools, and nothing compiles a prompt), and a secret, binding or env var a plugin reads.
An upstream minor this package runs on unchanged is admitted by raising that range's
ceiling past it and keeping its floor, in a patch; the floor goes up only when a change
here needs the new minor.

**The core and harnesses references say different things, and both are
load-bearing.** The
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

**Think's packages are optional peers.** `@cloudflare/think`, `@cloudflare/computer`
and `just-bash` are what every plugin here runs on, but `/repo-github/egress` needs
none of them, and a CLI harness's container imports it alone. Required, they would
make npm install Think into every CLI project with a GitHub token; optional, a `think`
agent lists them itself, as agents-harnesses' `/think` already asks it to. So a
Think-only package a plugin starts to need is an optional peer too.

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

## Copilot reviews a pull request once

Opening a pull request ready for review gets it one Copilot review, requested
automatically, and that is the only one it gets. A push asks for nothing, and a
second review happens only when a person requests one by hand.

So **never wait for a second review**: once Copilot's review has landed, answer
it and hand over, because polling for another waits on something that will not
come. Never request one either, since every review is billed. The workspace's
AGENTS.md, under "Pull requests", has how to tell a review has landed and how to
answer it.
