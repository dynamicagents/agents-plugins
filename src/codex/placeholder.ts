/**
 * What the container is given instead of a ChatGPT sign-in.
 *
 * Codex reads the claims of the tokens in `auth.json` and verifies nothing, so
 * unsigned tokens carrying the claims it reads are enough for it to call the
 * ChatGPT backend as a signed-in client. Every call goes to
 * {@link OPENAI_PLACEHOLDER_HOST}, and the egress rule (`./egress.ts`) swaps in
 * the real access token and account id on the Worker side.
 */

/** The host the CLI's model provider is pointed at, which the sandbox intercepts. */
export const OPENAI_PLACEHOLDER_HOST = "openai.harness.internal";

/** The account id the container holds, where the real one goes at egress. */
export const ACCOUNT_PLACEHOLDER = "acct-placeholder";

/**
 * How long the placeholder access token claims to live. Past its `exp` Codex
 * would refresh it, which egress does not forward, and every render writes a
 * new one.
 */
const PLACEHOLDER_LIFETIME_S = 365 * 86_400;

/** The `auth.json` a session's Codex reads, issued at `now`. */
export function placeholderAuth(now: number): string {
  const exp = Math.floor(now / 1000) + PLACEHOLDER_LIFETIME_S;
  const claims = {
    chatgpt_account_id: ACCOUNT_PLACEHOLDER,
    chatgpt_plan_type: "plus",
    chatgpt_user_id: "user-placeholder",
    user_id: "user-placeholder"
  };
  return JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: unsignedJwt({
        email: "placeholder@example.invalid",
        exp,
        "https://api.openai.com/auth": claims
      }),
      access_token: unsignedJwt({
        exp,
        "https://api.openai.com/auth": claims
      }),
      refresh_token: "rt-placeholder",
      account_id: ACCOUNT_PLACEHOLDER
    },
    last_refresh: new Date(now).toISOString()
  });
}

function unsignedJwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) =>
    btoa(JSON.stringify(value))
      .replace(/=+$/, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
  return `${part({ alg: "none", typ: "JWT" })}.${part(claims)}.placeholder`;
}
