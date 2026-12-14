import type { EgressCall, SandboxEgressRule } from "../sandbox/egress.js";
import { OPENAI_PLACEHOLDER_HOST } from "./placeholder.js";

/**
 * The ChatGPT sign-in, swapped in on the Worker side of a sandbox.
 *
 * Codex holds a placeholder `auth.json` and calls ChatGPT's backend at a
 * placeholder host over plain HTTP, which the harness intercepts
 * (`./daemon/index.ts` renders both). This sets the access token as the Bearer
 * and the account id as `chatgpt-account-id`, both from the deployment's
 * lookup, and forwards only what a run needs.
 */

/** ChatGPT's backend: the one destination that gets the sign-in. */
export const CHATGPT_HOST = "chatgpt.com";

/**
 * The model and the account's model list. Codex calls more of the backend,
 * analytics, settings and its apps, and carries on past a 404 from each.
 */
const FORWARDED = new Set([
  "/backend-api/codex/responses",
  "/backend-api/codex/models"
]);

/** A ChatGPT sign-in, as the egress sends it. */
export interface CodexCredential {
  accessToken: string;
  accountId: string;
}

export interface CodexEgressOptions {
  /**
   * The sign-in `call` runs on, or why there is none. Read on every request,
   * so a lookup that refreshes or rotates is seen at once.
   */
  credential(call: EgressCall): Promise<CodexCredential | { refused: string }>;
  label?: string;
}

/** The egress rule of a sandbox that runs Codex. */
export function codexEgress(options: CodexEgressOptions): SandboxEgressRule {
  const tag = options.label ?? "codex-egress";
  return {
    name: "codex",
    http: { [OPENAI_PLACEHOLDER_HOST]: `https://${CHATGPT_HOST}` },
    handle: async (call) => {
      if (!FORWARDED.has(call.target.pathname))
        return apiError(
          404,
          "not_forwarded",
          `the sandbox does not forward ${call.target.pathname}`
        );
      const credential = await options.credential(call);
      if ("refused" in credential) {
        console.error(`[${tag}] no ChatGPT sign-in`, {
          reason: credential.refused
        });
        // Not a 401: Codex answers one by refreshing its token, which the
        // container holds only a placeholder of.
        return apiError(
          503,
          "credential_unavailable",
          `no ChatGPT sign-in for this session: ${credential.refused}`
        );
      }
      const headers = new Headers(call.request.headers);
      headers.delete("host");
      headers.delete("proxy-authorization");
      headers.set("authorization", `Bearer ${credential.accessToken}`);
      headers.set("chatgpt-account-id", credential.accountId);
      const hasBody =
        call.request.method !== "GET" && call.request.method !== "HEAD";
      return fetch(call.target, {
        method: call.request.method,
        headers,
        ...(hasBody ? { body: call.request.body } : {}),
        redirect: "manual"
      });
    }
  };
}

/** An error in the shape Codex reads from its backend. */
function apiError(status: number, code: string, message: string): Response {
  return new Response(
    JSON.stringify({ error: { message, type: code, code } }),
    { status, headers: { "content-type": "application/json" } }
  );
}
