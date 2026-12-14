import { describe, expect, it } from "vitest";
import { claudeCodeHarness } from "../../claude-code/session.js";
import { codexHarness } from "../../codex/session.js";
import { sandboxHarness } from "./harness.js";

/** Core keeps an identity on the first kind that serves it, so each CLI names its own. */
describe("a sandbox harness's kind", () => {
  const options = {
    namespace: {} as DurableObjectNamespace,
    identity: { binding: "CODER", name: "coder" }
  };

  it("is the one it was given", () => {
    expect(sandboxHarness({ ...options, kind: "own" }).kind).toBe("own");
  });

  it("names the CLI for each CLI's own", () => {
    expect(claudeCodeHarness(options).kind).toBe("claude-code");
    expect(codexHarness(options).kind).toBe("codex");
  });
});
