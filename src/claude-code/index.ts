/**
 * `@dynamicagents/agents-plugins/claude-code` — a core harness that runs the
 * Claude Code CLI.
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
 * ## No credential enters the container
 *
 * The CLI is pointed at a placeholder host with a placeholder API key. The
 * sandbox's egress rule, {@link claudeCodeEgress}, sends its model calls to AI
 * Gateway through the Worker's `AI` binding, and the gateway pays for them.
 *
 * ## Requires
 *
 * An `AI` binding, and a `/sandbox` image with the CLI installed at a pinned
 * version. See the README.
 */
export { ClaudeCodeSession, claudeCodeHarness } from "./session.js";
export { claudeCodeEgress } from "./egress.js";
export type { ClaudeCodeEgressOptions } from "./egress.js";
export {
  ANTHROPIC_PLACEHOLDER_HOST,
  API_KEY_PLACEHOLDER
} from "./placeholder.js";
export { VERIFIED_CLAUDE_CODE_VERSION } from "./verified.js";
export { parseStream, toProgress, RATE_LIMIT_OK } from "./events.js";
export type {
  ClaudeCodeEvent,
  ClaudeCodeResult,
  ClaudeCodeUsage,
  LineState,
  RateLimitInfo
} from "./events.js";
export type { EffortLevel } from "./config.js";
