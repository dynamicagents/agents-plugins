import type { HarnessAddress, MemoryWrite } from "@dynamicagents/agents-core";
import type { RunPrelude } from "./wire.js";
import { SESSION_HOST, SESSION_PATHS } from "../constants.js";
import type { EgressCall, SandboxEgressRule } from "../egress.js";
import type { SessionFileRead } from "./object.js";

/**
 * A session's way back to its own sandbox: the run's prelude and memory for
 * the daemon, and core's tools for the CLI, on {@link SESSION_HOST}.
 *
 * Served on the Worker side and never forwarded. Whatever it reads or writes
 * is the scope of the sandbox the request came from, which the route it
 * registered names (`call.sandbox()`): a request can name any context in its
 * body, and none it does not run in by where it comes from.
 */

/**
 * Core's tool server as this rule calls it, which is
 * `createToolServer()` from `@dynamicagents/agents-core/mcp/server`. Handed in
 * rather than imported, because that subpath brings an MCP server package only
 * a deployment that serves the tools installs.
 */
export interface SessionToolServer {
  fetch(
    request: Request,
    env: unknown,
    scope: {
      agent: HarnessAddress;
      contextId: string;
      readFile?: (path: string, maxBytes: number) => Promise<SessionFileRead>;
      /** The session sandbox's stub, which a deployment's own tools reach the container through. */
      sessionObject?: unknown;
    }
  ): Promise<Response>;
}

/** The session sandbox as this rule calls it. */
interface SessionHost {
  runPrelude(): Promise<RunPrelude>;
  commitMemory(writes: MemoryWrite[]): Promise<unknown>;
  toolScope(): Promise<{ agent: HarnessAddress; contextId: string } | null>;
  readSessionFile(path: string, maxBytes: number): Promise<SessionFileRead>;
}

export function sessionEgress(options: {
  toolServer: SessionToolServer;
}): SandboxEgressRule {
  return {
    name: "session",
    // Never fetched: a rule's upstream is where a forwarding rule sends a
    // request, and this one answers every request itself.
    http: { [SESSION_HOST]: `https://${SESSION_HOST}` },
    handle: (call) => serve(call, options.toolServer)
  };
}

async function serve(
  call: EgressCall,
  toolServer: SessionToolServer
): Promise<Response> {
  const { pathname } = new URL(call.request.url);
  const method = call.request.method;
  const session = call.sandbox() as unknown as SessionHost;
  if (pathname === SESSION_PATHS.prelude && method === "GET")
    return Response.json(await session.runPrelude());
  if (pathname === SESSION_PATHS.memory && method === "POST") {
    const body = (await call.request.json().catch(() => null)) as {
      writes?: unknown;
    } | null;
    if (!Array.isArray(body?.writes))
      return new Response("a memory commit is { writes: MemoryWrite[] }", {
        status: 400
      });
    return Response.json(
      await session.commitMemory(body.writes as MemoryWrite[])
    );
  }
  if (pathname === SESSION_PATHS.tools) {
    const scope = await session.toolScope();
    if (!scope)
      return new Response("this session has run nothing yet", { status: 403 });
    return toolServer.fetch(call.request, call.env, {
      ...scope,
      readFile: (path, maxBytes) => session.readSessionFile(path, maxBytes),
      sessionObject: session
    });
  }
  return new Response(`nothing is served at ${pathname}`, { status: 404 });
}
