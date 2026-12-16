import { describe, expect, it } from "vitest";
import { agentEnv, asAgent, asUser, shellQuote } from "./agent-exec.js";

describe("asAgent", () => {
  it("drops every capability and changes identity in one step, then sets exactly the agent's environment", () => {
    expect(asAgent(["git", "status"], { CI: "1" })).toEqual([
      "/usr/bin/setpriv",
      "--reuid=10001",
      "--regid=10001",
      "--init-groups",
      "--inh-caps=-all",
      "--bounding-set=-all",
      "--",
      "/usr/bin/env",
      "-i",
      "HOME=/home/agent",
      "USER=agent",
      "LOGNAME=agent",
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      "CI=1",
      "git",
      "status"
    ]);
  });

  it("changes directory after the drop, before the environment and the command", () => {
    const argv = asAgent(["git", "status"], { CI: "1" }, "/workspace/repo");
    expect(
      argv.slice(argv.indexOf("/usr/bin/env"), argv.indexOf("CI=1"))
    ).toEqual([
      "/usr/bin/env",
      "-i",
      "-C",
      "/workspace/repo",
      "HOME=/home/agent",
      "USER=agent",
      "LOGNAME=agent",
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    ]);
    expect(argv.slice(-2)).toEqual(["git", "status"]);
  });

  it("puts a caller's environment on the agent's side of the drop, never root's", () => {
    const argv = asAgent(["true"], { LD_PRELOAD: "/workspace/evil.so" });
    expect(argv.indexOf("LD_PRELOAD=/workspace/evil.so")).toBeGreaterThan(
      argv.indexOf("--")
    );
  });

  it("refuses an empty command", () => {
    expect(() => asAgent([])).toThrow(/empty/);
  });

  it("gives the agent its own home", () => {
    expect(agentEnv({ CI: "1" })).toMatchObject({
      HOME: "/home/agent",
      USER: "agent",
      CI: "1"
    });
  });

  it("is asUser for the agent", () => {
    expect(asAgent(["true"], { CI: "1" }, "/workspace")).toEqual(
      asUser(
        { name: "agent", uid: 10001, gid: 10001, home: "/home/agent" },
        ["true"],
        { CI: "1" },
        "/workspace"
      )
    );
  });

  it("quotes for sh with nothing expanded", () => {
    expect(shellQuote("it's $HOME")).toBe(`'it'\\''s $HOME'`);
  });
});

describe("asUser", () => {
  const OTHER = {
    name: "keeper",
    uid: 10002,
    gid: 10002,
    home: "/home/keeper"
  };

  it("drops every capability and becomes the user, in that user's home", () => {
    expect(asUser(OTHER, ["id"])).toEqual([
      "/usr/bin/setpriv",
      "--reuid=10002",
      "--regid=10002",
      "--init-groups",
      "--inh-caps=-all",
      "--bounding-set=-all",
      "--",
      "/usr/bin/env",
      "-i",
      "HOME=/home/keeper",
      "USER=keeper",
      "LOGNAME=keeper",
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      "id"
    ]);
  });

  it("refuses an empty command", () => {
    expect(() => asUser(OTHER, [])).toThrow(/empty/);
  });

  it("refuses root's uid, and root's gid, each on its own", () => {
    expect(() => asUser({ ...OTHER, uid: 0 }, ["id"])).toThrow(/never root/);
    expect(() => asUser({ ...OTHER, gid: 0 }, ["id"])).toThrow(/never root/);
  });
});
