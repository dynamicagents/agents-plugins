import { afterEach, describe, expect, it, vi } from "vitest";
import { egressPlan, sandboxEgress } from "../sandbox/egress.js";
import { codexEgress, type CodexEgressOptions } from "./egress.js";
import { ACCOUNT_PLACEHOLDER, OPENAI_PLACEHOLDER_HOST } from "./placeholder.js";

/** The ChatGPT sign-in on the Worker side of a sandbox. */

const SANDBOX = "CODING_SANDBOX/slot-1";
const SIGN_IN = { accessToken: "at-real", accountId: "acct-real" };

function upstream(): { calls: Request[] } {
  const calls: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    calls.push(new Request(input as RequestInfo, init));
    return new Response("{}", { status: 200 });
  });
  return { calls };
}

/** A request Codex makes, through the routes a sandbox registers. */
function send(
  credential: CodexEgressOptions["credential"],
  path: string,
  method = "POST"
) {
  const rule = codexEgress({ credential });
  const { http } = egressPlan([rule], SANDBOX);
  return sandboxEgress(
    new Request(`http://${OPENAI_PLACEHOLDER_HOST}${path}`, {
      method,
      headers: {
        authorization: "Bearer placeholder-jwt",
        "chatgpt-account-id": ACCOUNT_PLACEHOLDER,
        "proxy-authorization": "Basic x"
      },
      ...(method === "POST" ? { body: '{"model":"m"}' } : {})
    }),
    http,
    {},
    [rule]
  );
}

afterEach(() => vi.restoreAllMocks());

describe("codexEgress", () => {
  it("sends a model call to ChatGPT with the sign-in in place of the placeholders", async () => {
    const { calls } = upstream();
    const looked: string[] = [];
    const response = await send(async (call) => {
      looked.push(call.target.href);
      return SIGN_IN;
    }, "/backend-api/codex/responses");
    expect(response.status).toBe(200);
    expect(looked).toEqual(["https://chatgpt.com/backend-api/codex/responses"]);
    const [call] = calls;
    expect(call!.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(call!.headers.get("authorization")).toBe("Bearer at-real");
    expect(call!.headers.get("chatgpt-account-id")).toBe("acct-real");
    expect(call!.headers.get("proxy-authorization")).toBeNull();
    expect(await call!.text()).toBe('{"model":"m"}');
  });

  it("forwards the model list", async () => {
    const { calls } = upstream();
    await send(async () => SIGN_IN, "/backend-api/codex/models", "GET");
    expect(calls.map((call) => call.url)).toEqual([
      "https://chatgpt.com/backend-api/codex/models"
    ]);
  });

  it("forwards nothing else of the backend, and looks up no sign-in for it", async () => {
    const { calls } = upstream();
    const lookup = vi.fn(async () => SIGN_IN);
    for (const path of [
      "/backend-api/wham/apps",
      "/backend-api/codex/analytics-events/events",
      "/backend-api/codex/responses/compact/../../me"
    ]) {
      const response = await send(lookup, path);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        error: { code: "not_forwarded" }
      });
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("answers a 503 when the lookup refuses, so Codex does not refresh a token it does not hold", async () => {
    const { calls } = upstream();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await send(
      async () => ({ refused: "no sign-in for this identity" }),
      "/backend-api/codex/responses"
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: {
        code: "credential_unavailable",
        message: expect.stringContaining("no sign-in for this identity")
      }
    });
    expect(calls).toEqual([]);
  });
});
