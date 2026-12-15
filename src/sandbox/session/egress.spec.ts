import { describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { eventually, freshSession } from "../../../test/sandbox/do.js";
import { SESSION_HOST, SESSION_PATHS } from "../constants.js";

/**
 * A session's own host, through the intercept its sandbox registers, as the
 * daemon and the CLI reach it. The tool server is the test worker's, which
 * answers with the scope it was handed.
 */

const at = (path: string) => `http://${SESSION_HOST}${path}`;

/** A session that has run once, so its scope is recorded. */
async function ran(label: string) {
  const session = await freshSession(label);
  await session.submit("hi", "op-1");
  await eventually(
    () => session.events(),
    (events) => events.some((e) => e.type === "run-end")
  );
  return session;
}

describe("the session host", () => {
  it("hands core's tools the scope of the sandbox the request came from, whatever the request says", async () => {
    const session = await ran("tools");
    const answer = await session.stub.throughEgress(at(SESSION_PATHS.tools), {
      method: "POST",
      body: JSON.stringify({ contextId: "someone-else's" })
    });
    expect(answer.split(" ")[0]).toBe("200");
    expect(JSON.parse(answer.slice(4))).toEqual({
      agent: session.reportTo,
      contextId: session.contextId,
      files: true,
      // A deployment's own tools reach the session sandbox through it.
      sessionObject: session.contextId
    });
  });

  it("serves no tools before the session has run anything", async () => {
    const session = await freshSession("no-scope");
    await session.stub.ensureRunning();
    expect(await session.stub.throughEgress(at(SESSION_PATHS.tools))).toBe(
      "403 this session has run nothing yet"
    );
  });

  it("reads a file for the tools only under /workspace", async () => {
    const session = await ran("files");
    for (const path of ["/etc/passwd", "../etc/passwd"]) {
      const answer = await session.stub.throughEgress(
        at(`${SESSION_PATHS.tools}?read=${encodeURIComponent(path)}`)
      );
      expect(JSON.parse(answer.slice(4))).toEqual({
        ok: false,
        reason: `${path} is outside /workspace`
      });
    }
  });

  /**
   * The fake container serves no file streams, so the disk is the instance's
   * own `stat` and `readFile`, replaced for this test.
   */
  it("reads a file for the tools only up to the size they ask for", async () => {
    const session = await freshSession("cap");
    const sizes: Record<string, number> = {
      "/workspace/small.txt": 64,
      "/workspace/large.txt": 65
    };
    const reads = await runInDurableObject(session.stub, async (instance) => {
      instance.stat = async (path) => ({
        type: "file",
        size: sizes[path]!,
        modifiedAt: 0,
        mode: 0o644
      });
      instance.readFile = async (path) =>
        new TextEncoder().encode("a".repeat(sizes[path]!));
      const read = [
        await instance.readSessionFile("small.txt", 64),
        await instance.readSessionFile("large.txt", 64)
      ];
      // A file that grew between its stat and its read.
      instance.readFile = async () => new TextEncoder().encode("a".repeat(65));
      return [...read, await instance.readSessionFile("small.txt", 64)];
    });
    expect(reads).toEqual([
      { ok: true, bytes: new TextEncoder().encode("a".repeat(64)) },
      { ok: false, reason: "large.txt is over 64 bytes" },
      { ok: false, reason: "small.txt is over 64 bytes" }
    ]);
  });

  it("hands the daemon the run's prelude", async () => {
    const session = await ran("prelude");
    const answer = await session.stub.throughEgress(at(SESSION_PATHS.prelude));
    expect(JSON.parse(answer.slice(4))).toMatchObject({
      version: "v1",
      definition: { soul: "be brief" },
      memory: [],
      compactInstructions: "keep the plan"
    });
  });

  it("refuses a memory commit that is not one, and serves nothing else", async () => {
    const session = await ran("refusals");
    expect(
      await session.stub.throughEgress(at(SESSION_PATHS.memory), {
        method: "POST",
        body: "{}"
      })
    ).toBe("400 a memory commit is { writes: MemoryWrite[] }");
    expect(await session.stub.throughEgress(at("/elsewhere"))).toBe(
      "404 nothing is served at /elsewhere"
    );
  });
});
