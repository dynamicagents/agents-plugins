/**
 * The effort levels `claude --effort` accepts: a driver option
 * (`./daemon/index.ts`).
 *
 * Spelled out rather than `string`, because an unrecognised effort is **warned
 * about on stderr and then ignored**, leaving the session at the model's
 * default. A typo here does not fail, it quietly buys nothing, and stderr from a
 * headless session reaches an operator far less reliably than a type error
 * reaches a developer.
 *
 * A model that does not carry a level is the same silence: the CLI clamps down
 * to `high` rather than refusing, so asking for more than a model offers is
 * indistinguishable from asking for `high`.
 */
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
