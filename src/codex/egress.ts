import type { EgressCall, SandboxEgressRule } from "../sandbox/egress.js";
import { DEFAULT_GATEWAY, forwardToGateway } from "../sandbox/gateway.js";
import { CODEX_PROMPT_CACHE_TTL } from "./cache.js";
import { OPENAI_PLACEHOLDER_HOST } from "./placeholder.js";

/**
 * Codex's model traffic, sent to AI Gateway (`../sandbox/gateway.ts`).
 *
 * Codex calls the Responses API at a placeholder host over plain HTTP, which
 * the harness intercepts, through the provider the driver renders
 * (`./daemon/index.ts`). It sends no key, and the gateway pays. A deployment
 * with credentials of its own lists a rule of its own for the same host, and
 * hands the driver the provider that rule expects.
 *
 * Each request asks OpenAI to keep its prompt cache for as long as the API
 * allows (`./cache.ts`), which Codex does not ask for itself.
 */

export interface CodexEgressOptions {
  /** AI Gateway's id. @default "default" */
  gateway?: string;
}

/** The egress rule of a sandbox that runs Codex. */
export function codexEgress(
  options: CodexEgressOptions = {}
): SandboxEgressRule {
  const gateway = options.gateway ?? DEFAULT_GATEWAY;
  return {
    name: "codex",
    // Never fetched: every request goes to the gateway, through the binding.
    http: { [OPENAI_PLACEHOLDER_HOST]: "https://api.openai.com" },
    handle: async (call) =>
      forwardToGateway(await withPromptCache(call), {
        gateway,
        provider: "openai",
        endpoints: ["v1/responses"]
      })
  };
}

/**
 * `call` with `prompt_cache_options.ttl` set on a Responses request that names
 * none. Only a plain JSON body is read: a compressed one goes as it came.
 */
async function withPromptCache(call: EgressCall): Promise<EgressCall> {
  const { request } = call;
  const encoding = request.headers.get("content-encoding");
  if (
    request.method !== "POST" ||
    !new URL(request.url).pathname.endsWith("/v1/responses") ||
    (encoding !== null && encoding !== "identity")
  )
    return call;
  const text = await request.text();
  let body = text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      !("prompt_cache_options" in parsed)
    )
      body = JSON.stringify({
        ...parsed,
        prompt_cache_options: { ttl: CODEX_PROMPT_CACHE_TTL }
      });
  } catch {
    // Not JSON: forwarded as it came, for the API to answer.
  }
  return {
    ...call,
    request: new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body
    })
  };
}
