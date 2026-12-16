import { describe, expect, it } from "vitest";
import capture from "../../test/fixtures/codex-probe-capture.json";
import { egressPlan, sandboxEgress } from "../sandbox/egress.js";
import { codexEgress } from "./egress.js";
import { OPENAI_PLACEHOLDER_HOST } from "./placeholder.js";

/**
 * Codex's model calls on the Worker side of a sandbox: through the routes a
 * sandbox registers, to AI Gateway's OpenAI path.
 */

const SANDBOX = "CODING_SANDBOX/slot-1";

function send(
  path: string,
  method = "POST",
  options = {},
  sent: { body?: string; headers?: Record<string, string> } = {}
) {
  const calls: { url: string; headers: Headers; body?: string }[] = [];
  const AI = {
    async fetch(url: string, init: RequestInit) {
      calls.push({
        url,
        headers: new Headers(init.headers),
        ...(init.body ? { body: await new Response(init.body).text() } : {})
      });
      return new Response("{}");
    }
  };
  const rule = codexEgress(options);
  return {
    calls,
    response: sandboxEgress(
      new Request(`http://${OPENAI_PLACEHOLDER_HOST}${path}`, {
        method,
        headers: {
          authorization: "Bearer stray",
          "x-codex-turn-metadata": "t",
          ...sent.headers
        },
        ...(method === "POST" ? { body: sent.body ?? '{"model":"m"}' } : {})
      }),
      egressPlan([rule], SANDBOX).http,
      { AI },
      [rule]
    )
  };
}

describe("codexEgress", () => {
  it("intercepts Codex's placeholder host and gives it no environment: the provider carries no key", () => {
    const rule = codexEgress();
    expect(Object.keys(rule.http ?? {})).toEqual([OPENAI_PLACEHOLDER_HOST]);
    expect(rule.env).toBeUndefined();
  });

  it("sends a model call to the gateway's OpenAI path, with no credential, naming the session", async () => {
    const { calls, response } = send("/v1/responses", "POST", {
      gateway: "coding"
    });
    expect((await response).status).toBe(200);
    expect(calls.map((c) => c.url)).toEqual([
      "https://workers-binding.ai/ai-gateway/gateways/coding/openai/v1/responses"
    ]);
    expect(calls[0]!.headers.get("authorization")).toBeNull();
    expect(calls[0]!.headers.get("x-codex-turn-metadata")).toBe("t");
    expect(calls[0]!.headers.get("cf-aig-metadata")).toBe(
      JSON.stringify({ sandbox: SANDBOX })
    );
  });

  it("asks for the longest prompt cache the API keeps, unless the request names one", async () => {
    const forwarded = async (body: string, headers = {}) => {
      const { calls, response } = send(
        "/v1/responses",
        "POST",
        {},
        {
          body,
          headers
        }
      );
      expect((await response).status).toBe(200);
      return calls[0]!.body;
    };
    expect(JSON.parse((await forwarded('{"model":"m"}'))!)).toEqual({
      model: "m",
      prompt_cache_options: { ttl: "30m" }
    });
    const named = '{"model":"m","prompt_cache_options":{"ttl":"5m"}}';
    expect(await forwarded(named)).toBe(named);
    expect(await forwarded("not json")).toBe("not json");
    // A compressed body is not read: it goes as it came.
    expect(
      await forwarded('{"model":"m"}', { "content-encoding": "zstd" })
    ).toBe('{"model":"m"}');
  });

  it("forwards every request the verified version makes", async () => {
    for (const request of capture.requests) {
      const { calls, response } = send(request.path, request.method);
      expect((await response).status, request.path).toBe(200);
      expect(calls).toHaveLength(1);
    }
  });

  it("forwards nothing else, the model list included", async () => {
    for (const path of ["/v1/models", "/backend-api/codex/responses"]) {
      const { calls, response } = send(path, "GET");
      expect((await response).status).toBe(404);
      expect(calls).toEqual([]);
    }
  });
});
