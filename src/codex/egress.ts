import type { SandboxEgressRule } from "../sandbox/egress.js";
import { DEFAULT_GATEWAY, forwardToGateway } from "../sandbox/gateway.js";
import { OPENAI_PLACEHOLDER_HOST } from "./placeholder.js";

/**
 * Codex's model traffic, sent to AI Gateway (`../sandbox/gateway.ts`).
 *
 * Codex calls the Responses API at a placeholder host over plain HTTP, which
 * the harness intercepts, through the provider the driver renders
 * (`./daemon/index.ts`). It sends no key, and the gateway pays. A deployment
 * with credentials of its own lists a rule of its own for the same host, and
 * hands the driver the provider that rule expects.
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
    handle: (call) =>
      forwardToGateway(call, {
        gateway,
        provider: "openai",
        endpoints: ["v1/responses"]
      })
  };
}
