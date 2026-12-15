/**
 * `@dynamicagents/agents-plugins/codex`: a core harness that runs OpenAI's
 * Codex CLI.
 *
 * ## What it contributes
 *
 * **A session sandbox and a harness.** {@link CodexSession} is one context's
 * session: one container, one long-lived `codex app-server` that takes input
 * while it works, and core's run ledger around it (`/sandbox`'s
 * `HarnessSessionObject`). {@link codexHarness} is what a step agent's
 * `harness()` returns. The image's daemon runs
 * `@dynamicagents/agents-plugins/codex/daemon`'s driver.
 *
 * ## No credential enters the container
 *
 * Codex's model provider is a placeholder host, with no key. The sandbox's
 * egress rule, {@link codexEgress}, sends its model calls to AI Gateway
 * through the Worker's `AI` binding, and the gateway pays for them.
 *
 * ## Requires
 *
 * An `AI` binding, and a `/sandbox` image with the CLI installed at
 * {@link VERIFIED_CODEX_VERSION}. See the README.
 */
export { CodexSession, codexHarness } from "./session.js";
export { codexEgress } from "./egress.js";
export type { CodexEgressOptions } from "./egress.js";
export { OPENAI_PLACEHOLDER_HOST } from "./placeholder.js";
export { VERIFIED_CODEX_VERSION } from "./verified.js";
