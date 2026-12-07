import { describe, expect, it } from "vitest";
import { sandboxName, sandboxRepoOf } from "./name.js";

describe("a sandbox's repository, read back from its name", () => {
  it("is what the name was given, a sentinel included", () => {
    for (const repo of ["Looping-AI/coding-agents", "<worktree:o/r:3>"])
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
