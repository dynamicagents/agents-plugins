import type { Harness } from "@dynamicagents/agents-core";
import { HarnessSessionObject } from "../sandbox/session/object.js";
import {
  sandboxHarness,
  type SandboxHarnessOptions
} from "../sandbox/session/harness.js";
import { credentialHost, type CredentialLease } from "./egress.js";
import type { Lead } from "./credentials.js";

/** This harness's `kind`, which an identity it serves is kept on. */
const CLAUDE_CODE_HARNESS = "claude-code";

/**
 * A context's Claude Code session, in a sandbox of its own. A deployment
 * subclasses it with its sandbox config, whose `egress.rules` carry
 * {@link file://./egress.ts claudeCodeEgress} and `sessionEgress`, and names
 * its credentials.
 *
 * The credential pool is this sandbox's, as `claudeCodeEgress` leases it by
 * default: a refusal moves only this session's lead, and every run starts with
 * the marks cleared, so a credential that recovered is tried again.
 */
export abstract class ClaudeCodeSession<Env extends object = Cloudflare.Env>
  extends HarnessSessionObject<Env>
  implements CredentialLease
{
  readonly #pool = credentialHost({
    storage: this.ctx.storage,
    credentials: () => this.claudeCredentials()
  });

  /** The deployment's `claude setup-token` credentials, read when one is leased. */
  protected abstract claudeCredentials(): readonly string[];

  /** Admits the run's credential: an override calls `super.beforeRun()`. */
  protected override async beforeRun(): Promise<void> {
    await super.beforeRun();
    await this.#pool.admit();
  }

  lead(): Promise<Lead> {
    return this.#pool.lead();
  }

  spend(id: string, resetAt: number): Promise<Lead> {
    return this.#pool.spend(id, resetAt);
  }

  reject(id: string): Promise<Lead> {
    return this.#pool.reject(id);
  }
}

/** Core's `Harness` over a deployment's {@link ClaudeCodeSession} sandboxes: what its step agent's `harness()` returns. */
export function claudeCodeHarness(
  options: Omit<SandboxHarnessOptions, "kind">
): Harness {
  return sandboxHarness({ ...options, kind: CLAUDE_CODE_HARNESS });
}
