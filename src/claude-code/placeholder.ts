/**
 * What the container is given instead of a credential.
 *
 * Claude Code does not validate it locally, and the egress rule drops it on the
 * way out: AI Gateway holds the real key, or bills the call. So a `postinstall`
 * script that dumps the environment learns this and nothing else.
 *
 * Shaped like a real key deliberately: something that looks obviously fake
 * invites a future reader to "fix" it by putting the real one there.
 */
export const API_KEY_PLACEHOLDER = "sk-ant-api03-" + "0".repeat(24);

/** The host the CLI is pointed at by `ANTHROPIC_BASE_URL`, which the sandbox intercepts. */
export const ANTHROPIC_PLACEHOLDER_HOST = "anthropic.harness.internal";
