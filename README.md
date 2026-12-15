# @dynamicagents/agents-plugins

**Optional, composable capabilities for a Dynamic Agent.**

One subpath per plugin, one factory per subpath, config passed at instantiation. Your bundle
grows only with what you import.

```bash
npm install @dynamicagents/agents-plugins
```

> The agent side of Dynamic Agents:
> [`@dynamicagents/agents-core`](https://github.com/dynamicagents/agents-core) (the mandatory foundation) ·
> **`@dynamicagents/agents-plugins`** (this) ·
> [`create-dynamicagents`](https://github.com/dynamicagents/create-dynamicagents) (scaffolds an agent that composes them: `npm create dynamicagents`).
>
> Coming from `@dynamicagents/plugins`: the subpaths are the same, so replace the dependency and
> every import specifier, and take `@dynamicagents/agents-core` at the range [`package.json`](package.json) peers on.

---

## The one file you edit

An agent installs plugins by listing them in `getPlugins()`, on a `StepAgent` from
`@dynamicagents/agents-core/agent` or a `SubAgent` from `@dynamicagents/agents-core/subagent`:

```ts
// src/agents/coder/agent.ts
import { StepAgent } from "@dynamicagents/agents-core/agent";
import { browser } from "@dynamicagents/agents-plugins/browser";
import {
  computer,
  computerWorkspace
} from "@dynamicagents/agents-plugins/computer";
// `sandboxConfig` names the `/sandbox` object this agent works in.
import { repo } from "@dynamicagents/agents-plugins/repo-github";

export class Coder extends StepAgent<Env> {
  // The tools run commands in a container, so the agent's own workspace —
  // what Think's `read` and `write` work on — has to be that container's.
  override workspace = computerWorkspace(sandboxConfig(this.env), () =>
    this.pluginContext().runtime()
  );

  override getPlugins() {
    return [
      browser({ binding: this.env.BROWSER, loader: this.env.LOADER }),
      computer({ shell: "bash" }),
      repo(repoConfig(this.env))
    ];
  }
}
```

Delete a line and that module leaves your bundle entirely. Nothing in core imports a plugin,
and there is **no root barrel** — `@dynamicagents/agents-plugins` on its own does not resolve — so the
guarantee is structural rather than a tree-shaker's opinion. `npm run verify:exports` asserts
it on the built graph before every publish.

`getPlugins()` is a method, not a module-level array: on Workers `env` does not exist at
module scope. Core checks the list when the agent starts — every declared binding present,
every tool name offered once — so a wiring fault fails the start with a sentence naming the
plugin, not the first turn.

A plugin's tools are the same wherever it is installed, so what a sub-agent must not have is
left out of its own `getPlugins()`, and `restrictTools` from `@dynamicagents/agents-core` narrows a
plugin to the tools an install names.

---

## The plugins

| Subpath                            | What it adds                                                                                              | Needs                                              |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| [`/browser`](src/browser/)         | Drive a persistent browser by writing code, over Browser Run                                              | `BROWSER` (paid plan), `LOADER`                    |
| [`/claude-code`](src/claude-code/) | A harness whose sessions are a long-lived Claude Code, one sandbox per context                            | `AI`, a gateway that pays for the model calls      |
| [`/codex`](src/codex/)             | A harness whose sessions are a long-lived Codex, one sandbox per context                                  | `AI`, a gateway that pays for the model calls      |
| [`/computer`](src/computer/)       | An agent's tools over a sandbox — `exec`, `grep`, `edit` — and the workspace Think's file tools use       | a `/sandbox` object                                |
| [`/repo-github`](src/repo-github/) | Clone, commit, push a branch, open a pull request on GitHub — over any container                          | `GITHUB_TOKEN`, or one per owner                   |
| [`/sandbox`](src/sandbox/)         | A container whose disk is the checkout, driven from a Durable Object through `agents`' `ContainerHarness` | `@cloudflare/sandbox`, an image running its daemon |
| [`/scratch`](src/scratch/)         | A throwaway git repository with no remote, for work that needs a container but no checkout                | —                                                  |

Each directory has its own README with the config shape and a paste-ready `wrangler.jsonc`
snippet — a plugin cannot add its own binding, which is why it declares what it needs.

---

## Writing one

```ts
import { definePlugin, type AgentPlugin } from "@dynamicagents/agents-core";
import { tool } from "ai";

export function scraper(config: { apiKey: () => string }): AgentPlugin {
  return definePlugin({
    name: "scraper",
    tools: (ctx) => ({ fetch_page: tool({/* … */}) }),
    context: [
      { provider: { get: async () => "You can fetch and summarize a page." } }
    ],
    requires: { secrets: ["SCRAPER_API_KEY"] }
  });
}
```

The rules the whole design rests on:

- **Never name a consumer's `Env`.** It is an ambient interface `wrangler types` generates
  into _their_ app. Take bindings and secrets as config, which is also the only thing that
  works on Workers, where `env` has no module scope.
- **`definePlugin` sets `contractVersion`** from the core you compiled against. Never write
  that number as a literal — the point is that it moves, so a version train that leaves one
  repo behind fails at startup with a sentence instead of a structural-type error.
- **Give a context block a get-only provider.** A block with no provider is wired as a
  writable one, which the model can overwrite with `set_context`.
- **Read `ctx.runtime()` inside `execute`, never while building tools.** It is what a
  sub-agent's spec prepared for the running dispatch, and it belongs to the turn.

A write that must not happen twice — a comment, a reply — is a Think `action()` in
`actions(ctx)`, with an idempotency key, so a recovered turn replays it rather than
repeating it. [`/repo-github`](src/repo-github/) has two.

A plugin that runs an agent's whole conversation, rather than adding tools to one, is a core
`Harness` a step agent returns from `harness()`: see [`/claude-code`](src/claude-code/).

## Testing

Specs run inside real workerd via `@cloudflare/vitest-plugin`, with the harness from
`@dynamicagents/agents-core/testing`.

```bash
npm test          # the whole suite, no credentials and no network
npm run check     # prettier + eslint + tsc + build, then verify:exports over it
```

### Working against an unpublished core

A plain `npm install` resolves `@dynamicagents/agents-core` from whatever this branch's
`package.json` declares — `AGENTS.md` says which — and does it right over a local build
you are testing against.

```bash
npm run link:local   # npm pack + tarball install from ../agents-core
```

Run it after changing core, **and after any `npm install` here**, which silently
undoes it. Skipping it is quiet and misleading: `tsc` reports errors in _this_
repo's source for a contract change sitting uninstalled one directory away.

`npm pack` + tarball, deliberately — not `npm link`, which symlinks the checkout and
gives it its own copy of every peer. Two copies of `agents` in one bundle breaks the
`Session` types and every `instanceof`, at runtime rather than at the type level.
Nothing is written to `package.json`, so CI never builds against a local checkout.

## License

Apache-2.0
