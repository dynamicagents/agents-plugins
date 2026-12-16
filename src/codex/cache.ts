/**
 * The prompt cache `codexEgress` asks OpenAI for (`./egress.ts`): the Responses
 * API takes `"30m"` as `prompt_cache_options.ttl` and refuses any other value,
 * and Codex sends none of its own on the API. An idle session compacts shortly
 * before it lapses (`../sandbox/session/object.ts`), while the conversation is
 * still cached.
 */
export const CODEX_PROMPT_CACHE_TTL = "30m";

/** {@link CODEX_PROMPT_CACHE_TTL}, in milliseconds. */
export const CODEX_PROMPT_CACHE_MS = 30 * 60_000;
