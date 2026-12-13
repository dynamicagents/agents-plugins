import { describe, expect, it } from "vitest";
import { sandboxName, sandboxRepoOf, sessionSandboxName } from "./name.js";

describe("a sandbox's repository, read back from its name", () => {
  it("is what the name was given, a sentinel included", () => {
    for (const repo of ["Looping-AI/coding-agents", "session:0f"])
      expect(sandboxRepoOf(sandboxName("caller", repo))).toBe(repo);
  });

  it("survives a caller key that holds a pipe", () => {
    expect(sandboxRepoOf(sandboxName("a|o/x", "o/r"))).toBe("o/r");
  });

  it("is nothing for a caller-level sandbox or a name this did not make", () => {
    expect(sandboxRepoOf(sandboxName("caller"))).toBeUndefined();
    expect(sandboxRepoOf("SANDBOX")).toBeUndefined();
    expect(sandboxRepoOf("caller|")).toBeUndefined();
  });
});

describe("a session's name", () => {
  it("is one per step agent and context: binding, name and context id", async () => {
    const name = await sessionSandboxName(
      { binding: "CODING", name: "caller" },
      "ctx"
    );
    expect(
      await sessionSandboxName({ binding: "CODING", name: "caller" }, "ctx")
    ).toBe(name);
    for (const [binding, caller, context] of [
      ["REVIEW", "caller", "ctx"],
      ["CODING", "another", "ctx"],
      ["CODING", "caller", "ctx-2"]
    ])
      expect(
        await sessionSandboxName({ binding, name: caller }, context)
      ).not.toBe(name);
  });
});
