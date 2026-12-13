/**
 * `@dynamicagents/agents-plugins/claude-code` — a core harness that runs the
 * Claude Code CLI.
 *
 * ## Why this exists
 *
 * A Claude **subscription** credential does not work for raw Messages API calls
 * on a frontier model: every Opus call returns `429` in ~10 ms at zero tokens.
 * The same credential, sent by the Claude Code client, succeeds. The harness is
 * the unlock, so the way to reach those models on a subscription is to run the
 * sanctioned client, which is what this plugin makes a harness of.
 *
 * ## What it contributes
 *
 * **A session sandbox and a harness.** {@link ClaudeCodeSession} is one
 * context's session: one container, one long-lived CLI that takes input while
 * it works, and core's run ledger around it (`/sandbox`'s
 * `HarnessSessionObject`). {@link claudeCodeHarness} is what a step agent's
 * `harness()` returns. The image's daemon runs
 * `@dynamicagents/agents-plugins/claude-code/daemon`'s driver.
 *
 * ## The credential never enters the container
 *
 * The session is launched with a placeholder and a placeholder host. The
 * sandbox's egress rule, {@link claudeCodeEgress}, swaps in a real credential
 * on the Worker side, leased from the pool the session sandbox holds.
 *
 * ## The 5-hour and weekly limits are routed around, not predicted
 *
 * **No budget gate, and one must not come back.** An estimate of spend is a
 * guess about a bucket nobody can read, and it only moves when a run *ends*, so
 * it caps nothing, it only refuses to start.
 *
 * The egress sees Anthropic's actual response, which is the one place the
 * bucket announces itself. So the credential is a **pool**: the first usable
 * entry is used, a refusal marks it spent until its reset and advances the lead,
 * and the client's own retry, prompted by a rewritten `retry-after`, lands on
 * the next one. When every entry is spent the run fails cleanly with the reset
 * time. See {@link file://./credentials.ts}.
 *
 * ## Requires
 *
 * One or more `claude setup-token` credentials and a `/sandbox` image with the
 * CLI installed at a pinned version. See the README.
 */
export { ClaudeCodeSession, claudeCodeHarness } from "./session.js";
export { ANTHROPIC_HOST, claudeCodeEgress, credentialHost } from "./egress.js";
export type { ClaudeCodeEgressOptions, CredentialLease } from "./egress.js";
export {
  ANTHROPIC_PLACEHOLDER_HOST,
  CREDENTIAL_PLACEHOLDER
} from "./placeholder.js";
export { VERIFIED_CLAUDE_CODE_VERSION } from "./verified.js";
export { credentialPool, readRefusal } from "./credentials.js";
export type {
  CredentialPool,
  CredentialPoolConfig,
  CredentialState,
  CredentialStore,
  Lead,
  Refusal
} from "./credentials.js";
export { parseStream, toProgress, RATE_LIMIT_OK } from "./events.js";
export type {
  ClaudeCodeEvent,
  ClaudeCodeResult,
  ClaudeCodeUsage,
  LineState,
  RateLimitInfo
} from "./events.js";
export type { EffortLevel } from "./config.js";
