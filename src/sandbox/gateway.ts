import { CREDENTIAL_HEADERS, type EgressCall } from "./egress.js";

/**
 * A CLI's model traffic, forwarded to AI Gateway through the Worker's `AI`
 * binding: the provider-native path agents' `createAI` takes for core's own
 * models. The gateway pays, with the key it holds (BYOK) or by Unified Billing,
 * so no provider key exists anywhere a sandbox reaches, and every call shows
 * in the gateway's logs.
 *
 * A harness's egress rule calls this for its provider's placeholder host. What
 * the CLI sends as a credential is a placeholder, and is dropped here.
 */

/** The origin the `AI` binding's own `fetch` answers on. */
const BINDING_ORIGIN = "https://workers-binding.ai";

/** The gateway core's models log to unless a deployment names another. */
export const DEFAULT_GATEWAY = "default";

/** The `AI` binding's `fetch`, which its declared type leaves out. */
interface GatewayBinding {
  fetch(input: string, init: RequestInit): Promise<Response>;
}

/**
 * Never forwarded: the CLI's credential, and what the Worker's own fetch sets
 * or a gateway header would be mistaken for.
 */
const DROPPED = new Set([...CREDENTIAL_HEADERS, "host", "content-length"]);
const DROPPED_PREFIXES = ["cf-", "x-forwarded-"];

export interface GatewayRoute {
  /** AI Gateway's id. */
  gateway: string;
  /** The gateway's provider segment, such as `anthropic` or `openai`. */
  provider: string;
  /**
   * The provider's paths this forwards, without the leading slash. Any other
   * is answered 404 and never sent, so a sandbox cannot spend on an endpoint
   * no run needs. The binding's native route takes the vendor's own path,
   * `v1/` included, as agents' `resolveGatewayProvider` maps it; the REST
   * URL's `openai` base is `api.openai.com/v1`, and drops it.
   */
  endpoints: readonly string[];
}

/** `call` at AI Gateway, for the provider `route` names. */
export async function forwardToGateway(
  call: EgressCall,
  route: GatewayRoute
): Promise<Response> {
  const url = new URL(call.request.url);
  const endpoint = url.pathname.replace(/^\/+/, "");
  if (!route.endpoints.includes(endpoint))
    return new Response(
      `the sandbox does not forward ${url.pathname} to ${route.provider}`,
      { status: 404 }
    );
  const ai = call.env.AI as Partial<GatewayBinding> | undefined;
  if (typeof ai?.fetch !== "function")
    return new Response(
      "the Worker has no AI binding, which a CLI's model calls go through",
      { status: 500 }
    );
  const headers = new Headers();
  for (const [name, value] of call.request.headers) {
    if (DROPPED.has(name)) continue;
    if (DROPPED_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    headers.set(name, value);
  }
  // The one handle from a gateway log back to the session that made the call.
  if (call.sandboxName !== undefined)
    headers.set(
      "cf-aig-metadata",
      JSON.stringify({ sandbox: call.sandboxName })
    );
  const hasBody =
    call.request.method !== "GET" && call.request.method !== "HEAD";
  return ai.fetch(
    `${BINDING_ORIGIN}/ai-gateway/gateways/${encodeURIComponent(route.gateway)}/${route.provider}/${endpoint}${url.search}`,
    {
      method: call.request.method,
      headers,
      ...(hasBody ? { body: call.request.body } : {})
    }
  );
}
