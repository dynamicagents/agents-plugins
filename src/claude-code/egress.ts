import type { SandboxEgressRule } from "../sandbox/egress.js";
import { DEFAULT_GATEWAY, forwardToGateway } from "../sandbox/gateway.js";
import {
  ANTHROPIC_PLACEHOLDER_HOST,
  API_KEY_PLACEHOLDER
} from "./placeholder.js";

/**
 * Claude Code's model traffic, sent to AI Gateway (`../sandbox/gateway.ts`).
 *
 * The CLI reaches this over plain HTTP to a placeholder host the harness
 * intercepts, so nothing in the container terminates TLS, and holds a
 * placeholder API key, which is dropped here. This rule is the one place the
 * CLI is told where its model is and what it signs in with: its `env` reaches
 * every turn. A deployment with credentials of its own lists a rule of its own
 * for the same host instead.
 */

export interface ClaudeCodeEgressOptions {
  /** AI Gateway's id. @default "default" */
  gateway?: string;
}

/** The egress rule of a sandbox that runs Claude Code. */
export function claudeCodeEgress(
  options: ClaudeCodeEgressOptions = {}
): SandboxEgressRule {
  const gateway = options.gateway ?? DEFAULT_GATEWAY;
  return {
    name: "claude-code",
    // Never fetched: every request goes to the gateway, through the binding.
    http: { [ANTHROPIC_PLACEHOLDER_HOST]: "https://api.anthropic.com" },
    env: {
      ANTHROPIC_BASE_URL: `http://${ANTHROPIC_PLACEHOLDER_HOST}`,
      ANTHROPIC_API_KEY: API_KEY_PLACEHOLDER
    },
    handle: (call) =>
      forwardToGateway(call, {
        gateway,
        provider: "anthropic",
        endpoints: ["v1/messages"]
      })
  };
}
