/**
 * `@dynamicagents/agents-plugins/codex` — a core harness that runs OpenAI's
 * Codex CLI, signed in to ChatGPT.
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
 * ## The sign-in never enters the container
 *
 * Codex is given a placeholder ChatGPT sign-in and a placeholder host. The
 * sandbox's egress rule, {@link codexEgress}, swaps in the real access token
 * and account id on the Worker side, from a lookup the deployment passes.
 *
 * ## Requires
 *
 * A ChatGPT sign-in and a `/sandbox` image with the CLI installed at
 * {@link VERIFIED_CODEX_VERSION}. See the README.
 */
export { CodexSession, codexHarness } from "./session.js";
export { CHATGPT_HOST, codexEgress } from "./egress.js";
export type { CodexCredential, CodexEgressOptions } from "./egress.js";
export { ACCOUNT_PLACEHOLDER, OPENAI_PLACEHOLDER_HOST } from "./placeholder.js";
export { VERIFIED_CODEX_VERSION } from "./verified.js";
