import { describe, expect, it } from "vitest";
import type { EgressCall } from "./egress.js";
import { forwardToGateway, type GatewayRoute } from "./gateway.js";

/** A CLI's model call on its way to AI Gateway, through a recording `AI` binding. */

const ROUTE: GatewayRoute = {
  gateway: "gw-1",
  provider: "anthropic",
  endpoints: ["v1/messages"]
};

function binding(answer = () => new Response("ok")) {
  const calls: { url: string; init: RequestInit; body: string }[] = [];
  return {
    calls,
    AI: {
      async fetch(url: string, init: RequestInit) {
        const body =
          init.body === undefined || init.body === null
            ? ""
            : await new Response(init.body).text();
        calls.push({ url, init, body });
        return answer();
      }
    }
  };
}

function call(
  request: Request,
  env: Record<string, unknown>,
  sandboxName: string | null = "SESSIONS/s-1"
): EgressCall {
  return {
    request,
    target: new URL("https://never.example"),
    env,
    ...(sandboxName === null ? {} : { sandboxName }),
    sandbox: () => {
      throw new Error("the gateway never wakes the sandbox");
    }
  };
}

const sent = (path = "/v1/messages?beta=true") =>
  new Request(`http://anthropic.harness.internal${path}`, {
    method: "POST",
    headers: {
      authorization: "Bearer placeholder",
      "x-api-key": "sk-ant-api03-placeholder",
      "proxy-authorization": "Basic x",
      "cf-aig-authorization": "Bearer from-the-container",
      "cf-aig-metadata": '{"forged":true}',
      "x-forwarded-for": "10.0.0.1",
      "anthropic-beta": "a,b",
      "user-agent": "claude-cli/x",
      "content-type": "application/json"
    },
    body: '{"model":"m"}'
  });

describe("forwardToGateway", () => {
  it("sends the call to the gateway's provider path, with its query and body", async () => {
    const { calls, AI } = binding();
    const response = await forwardToGateway(call(sent(), { AI }), ROUTE);
    expect(response.status).toBe(200);
    expect(calls.map((c) => c.url)).toEqual([
      "https://workers-binding.ai/ai-gateway/gateways/gw-1/anthropic/v1/messages?beta=true"
    ]);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.body).toBe('{"model":"m"}');
  });

  it("drops every credential the container sent, and every header a gateway or proxy reads, and names the session", async () => {
    const { calls, AI } = binding();
    await forwardToGateway(call(sent(), { AI }), ROUTE);
    const headers = new Headers(calls[0]!.init.headers);
    for (const name of [
      "authorization",
      "x-api-key",
      "proxy-authorization",
      "cf-aig-authorization",
      "x-forwarded-for",
      "host",
      "content-length"
    ])
      expect(headers.get(name), name).toBeNull();
    expect(headers.get("cf-aig-metadata")).toBe(
      JSON.stringify({ sandbox: "SESSIONS/s-1" })
    );
    expect(headers.get("anthropic-beta")).toBe("a,b");
    expect(headers.get("user-agent")).toBe("claude-cli/x");
  });

  it("names no session it was not told", async () => {
    const { calls, AI } = binding();
    await forwardToGateway(call(sent(), { AI }, null), ROUTE);
    expect(
      new Headers(calls[0]!.init.headers).get("cf-aig-metadata")
    ).toBeNull();
  });

  it("answers a path no run needs itself, and sends nothing", async () => {
    const { calls, AI } = binding();
    const response = await forwardToGateway(
      call(sent("/v1/models"), { AI }),
      ROUTE
    );
    expect(response.status).toBe(404);
    expect(await response.text()).toMatch(/does not forward \/v1\/models/);
    expect(calls).toEqual([]);
  });

  it("says so when the Worker has no AI binding", async () => {
    const response = await forwardToGateway(call(sent(), {}), ROUTE);
    expect(response.status).toBe(500);
    expect(await response.text()).toMatch(/no AI binding/);
  });

  it("returns the gateway's answer untouched", async () => {
    const { AI } = binding(
      () =>
        new Response('{"error":"credits"}', {
          status: 402,
          headers: { "cf-aig-log-id": "log-1" }
        })
    );
    const response = await forwardToGateway(call(sent(), { AI }), ROUTE);
    expect(response.status).toBe(402);
    expect(response.headers.get("cf-aig-log-id")).toBe("log-1");
    expect(await response.text()).toBe('{"error":"credits"}');
  });
});
