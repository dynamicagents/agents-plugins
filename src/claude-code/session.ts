import type { Harness } from "@dynamicagents/agents-core";
import { HarnessSessionObject } from "../sandbox/session/object.js";
import { CLAUDE_CODE_PROMPT_CACHE_MS } from "./cache.js";
import {
  sandboxHarness,
  type SandboxHarnessOptions
} from "../sandbox/session/harness.js";

/** This harness's `kind`, which an identity it serves is kept on. */
const CLAUDE_CODE_HARNESS = "claude-code";

/**
 * A context's Claude Code session, in a sandbox of its own. A deployment
 * subclasses it with its sandbox config, whose `egress.rules` carry
 * {@link file://./egress.ts claudeCodeEgress} and `sessionEgress`, and whose
 * image's daemon runs `@dynamicagents/agents-plugins/claude-code/daemon`'s
 * driver.
 */
export abstract class ClaudeCodeSession<
  Env extends object = Cloudflare.Env
> extends HarnessSessionObject<Env> {
  protected readonly promptCacheMs = CLAUDE_CODE_PROMPT_CACHE_MS;
}

/** Core's `Harness` over a deployment's {@link ClaudeCodeSession} sandboxes: what its step agent's `harness()` returns. */
export function claudeCodeHarness(
  options: Omit<SandboxHarnessOptions, "kind">
): Harness {
  return sandboxHarness({ ...options, kind: CLAUDE_CODE_HARNESS });
}
