import type { Harness } from "@dynamicagents/agents-core";
import { HarnessSessionObject } from "../sandbox/session/object.js";
import { CODEX_PROMPT_CACHE_MS } from "./cache.js";
import {
  sandboxHarness,
  type SandboxHarnessOptions
} from "../sandbox/session/harness.js";

/** This harness's `kind`, which an identity it serves is kept on. */
const CODEX_HARNESS = "codex";

/**
 * A context's Codex session, in a sandbox of its own. A deployment subclasses
 * it with its sandbox config, whose `egress.rules` carry
 * {@link file://./egress.ts codexEgress} and `sessionEgress`, and whose image's
 * daemon runs `@dynamicagents/agents-plugins/codex/daemon`'s driver.
 */
export abstract class CodexSession<
  Env extends object = Cloudflare.Env
> extends HarnessSessionObject<Env> {
  protected readonly promptCacheMs = CODEX_PROMPT_CACHE_MS;
}

/** Core's `Harness` over a deployment's {@link CodexSession} sandboxes: what its step agent's `harness()` returns. */
export function codexHarness(
  options: Omit<SandboxHarnessOptions, "kind">
): Harness {
  return sandboxHarness({ ...options, kind: CODEX_HARNESS });
}
