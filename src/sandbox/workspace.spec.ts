import { describe, expect, it } from "vitest";
import { isUnder } from "./workspace.js";

describe("the workspace", () => {
  it("confines paths to the root, `..` included", () => {
    expect(isUnder("/workspace", "/workspace")).toBe(true);
    expect(isUnder("/workspace/a/./b", "/workspace")).toBe(true);
    expect(isUnder("/workspace/a/../b", "/workspace")).toBe(true);
    expect(isUnder("/workspace/../root", "/workspace")).toBe(false);
    expect(isUnder("/workspaces", "/workspace")).toBe(false);
    expect(isUnder("workspace", "/workspace")).toBe(false);
  });
});
