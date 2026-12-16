/**
 * How long Claude Code's prompt cache lives: the hour the driver tells it to
 * ask for (`./daemon/index.ts`), where it otherwise asks Anthropic for five
 * minutes. An idle session compacts shortly before it lapses
 * (`../sandbox/session/object.ts`), while the conversation is still cached.
 */
export const CLAUDE_CODE_PROMPT_CACHE_MS = 60 * 60_000;

/** What makes Claude Code mark its cache breakpoints `ttl: "1h"`. */
export const CLAUDE_CODE_PROMPT_CACHE_ENV = {
  ENABLE_PROMPT_CACHING_1H: "1"
} as const;
