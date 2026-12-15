import { describe, expect, it } from "vitest";
import capture from "../../test/fixtures/claude-code-probe-capture.json";
import { egressPlan, sandboxEgress } from "../sandbox/egress.js";
import { claudeCodeEgress } from "./egress.js";
import {
  ANTHROPIC_PLACEHOLDER_HOST,
  API_KEY_PLACEHOLDER
} from "./placeholder.js";

/**
 * Claude Code's model calls on the Worker side of a sandbox: through the
 * routes a sandbox registers, to AI Gateway's Anthropic path.
 */

const SANDBOX = "CODING_SANDBOX/slot-1";

function binding() {
  const calls: { url: string; headers: Headers; body: string }[] = [];
  return {
    calls,
    AI: {
      async fetch(url: string, init: RequestInit) {
        calls.push({
          url,
          headers: new Headers(init.headers),
          body:
            init.body === undefined || init.body === null
              ? ""
              : await new Response(init.body).text()
        });
        return new Response("ok");
      }
    }
  };
}

function send(request: Request, options = {}) {
  const rule = claudeCodeEgress(options);
  const { AI, calls } = binding();
  return {
    calls,
    response: sandboxEgress(request, egressPlan([rule], SANDBOX).http, { AI }, [
      rule
    ])
  };
}

/**
 * A request's headers as the verified version sent them, from the probe's
 * capture in `test/fixtures/`. The probe records a value that varies by
 * machine or run as `*`, and those are left out along with the connection's
 * own framing.
 */
function recordedHeaders(headers: Partial<Record<string, string>>): Headers {
  const out = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && value !== "*" && name !== "connection") {
      out.set(name, value);
    }
  }
  return out;
}

/** A request the verified version made, as the egress meets it. */
function recorded(
  request: (typeof capture.requests)[number],
  body?: string
): Request {
  return new Request(`http://${ANTHROPIC_PLACEHOLDER_HOST}${request.path}`, {
    method: request.method,
    headers: recordedHeaders(request.headers),
    ...(body === undefined ? {} : { body })
  });
}

/** The verified version's model call. */
const RECORDED_CALL = capture.requests.find(
  (request) =>
    request.method === "POST" && request.path.startsWith("/v1/messages")
)!;

describe("claudeCodeEgress's rule", () => {
  it("intercepts the CLI's placeholder host, and gives every turn the base URL and a placeholder key", () => {
    const rule = claudeCodeEgress();
    expect(Object.keys(rule.http ?? {})).toEqual([ANTHROPIC_PLACEHOLDER_HOST]);
    expect(rule.https).toBeUndefined();
    expect(rule.env).toEqual({
      ANTHROPIC_BASE_URL: `http://${ANTHROPIC_PLACEHOLDER_HOST}`,
      ANTHROPIC_API_KEY: API_KEY_PLACEHOLDER
    });
  });

  it("sends a model call to the gateway the deployment names, or core's default", async () => {
    const named = send(recorded(RECORDED_CALL, "{}"), { gateway: "coding" });
    await named.response;
    expect(named.calls[0]?.url).toBe(
      "https://workers-binding.ai/ai-gateway/gateways/coding/anthropic/v1/messages?beta=true"
    );
    const unnamed = send(recorded(RECORDED_CALL, "{}"));
    await unnamed.response;
    expect(unnamed.calls[0]?.url).toMatch(
      /\/ai-gateway\/gateways\/default\/anthropic\//
    );
  });
});

describe("claudeCodeEgress, on what the verified version sends", () => {
  /**
   * Every request, not only the model call: a request shape the rule missed
   * would carry the placeholder on.
   */
  it("sends no key on any request the verified version makes, and names the session", async () => {
    for (const request of capture.requests) {
      const { calls, response } = send(recorded(request));
      expect((await response).status).toBe(200);
      const headers = calls[0]!.headers;
      expect(headers.get("x-api-key")).toBeNull();
      expect(headers.get("authorization")).toBeNull();
      expect([...headers.values()].join(" ")).not.toContain(
        API_KEY_PLACEHOLDER
      );
      expect(headers.get("cf-aig-metadata")).toBe(
        JSON.stringify({ sandbox: SANDBOX })
      );
    }
  });

  it("forwards the beta list and user-agent untouched", async () => {
    const { calls, response } = send(recorded(RECORDED_CALL, "{}"));
    await response;
    expect(calls[0]?.headers.get("anthropic-beta")).toBe(
      RECORDED_CALL.headers["anthropic-beta"]
    );
    expect(calls[0]?.headers.get("user-agent")).toBe(
      RECORDED_CALL.headers["user-agent"]
    );
  });

  it("keeps the query string and the body", async () => {
    const { calls, response } = send(
      recorded(RECORDED_CALL, '{"model":"claude-opus-5"}')
    );
    await response;
    expect(new URL(calls[0]!.url).search).toBe("?beta=true");
    expect(calls[0]?.body).toBe('{"model":"claude-opus-5"}');
  });

  it("forwards nothing but the model call", async () => {
    const { calls, response } = send(
      new Request(`http://${ANTHROPIC_PLACEHOLDER_HOST}/api/oauth/profile`)
    );
    expect((await response).status).toBe(404);
    expect(calls).toEqual([]);
  });
});
