/**
 * `@dynamicagents/agents-plugins/sandbox/daemon` — the entrypoint of a sandbox image.
 *
 * Node, not a Worker: this is what the container runs. A consumer bundles it
 * with its own CLI options from its own `node_modules`, so the daemon and the
 * object speak one `agents` version.
 *
 * It is the harness daemon with one adapter that wears two faces. The root
 * session is the object's control channel: it answers at once and starts no
 * CLI, which is how the object starts a container without spending a run.
 * Every other session is a session sandbox's, whose CLI the session adapter
 * keeps running between runs (`./session-adapter.ts`), launched only once the
 * object has prepared this container's egress.
 */
import {
  CONTAINER_ENV,
  type ContainerAdapter
} from "agents/harness/container/daemon";
import {
  serveFromEnv,
  type DaemonServer
} from "agents/harness/container/runtime";
import { readFileSync } from "node:fs";
import { AGENT_HOME, AGENT_UID } from "../agent-exec.js";
import { EGRESS_READY, EGRESS_WAIT_MS } from "../constants.js";
import { SANDBOX_ROOT } from "../workspace.js";
import { withControlSession } from "./composite.js";
import { nodeSessionFs, nodeSessionSpawn, seedHome } from "./node.js";
import { sessionAdapter, type SessionDriver } from "./session-adapter.js";

export { withControlSession } from "./composite.js";
export {
  sessionAdapter,
  type DriverSignal,
  type LineState,
  type SessionAdapterOptions,
  type SessionCommand,
  type SessionDriver,
  type SessionFs,
  type SessionProcess,
  type SessionSpawn
} from "./session-adapter.js";
export type { RunPrelude } from "../session/wire.js";

export interface SandboxDaemonOptions {
  /**
   * The CLI the sessions run. Everything a sandbox decides about how it runs,
   * its user, its homes, its working directory and the wait for egress, is set
   * here and may not be passed.
   */
  readonly driver: SessionDriver;
  /** The environment the daemon was started with. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * The one capability the daemon holds, `CAP_NET_BIND_SERVICE`, which grants
 * nothing here. It is held so the daemon's capabilities are not a subset of
 * an agent process's: Linux then refuses same-uid processes its
 * `/proc/<pid>/environ` and `mem`, where the harness token is. Measured: a CLI
 * launched this way reads neither, and one that kept the capability reads the
 * token. A same-uid process can still signal the daemon, which ends the
 * container, as a crash would.
 */
const DAEMON_CAPABILITY = 10;

/** How the daemon launches the CLI: without the capability it holds. */
const DROP_DAEMON_CAPABILITY = [
  "/usr/bin/setpriv",
  "--ambient-caps=-all",
  "--inh-caps=-all",
  "--"
];

/**
 * Wait for this container's egress, then run the CLI in the workspace.
 *
 * `$1` is the runtime id the object writes into {@link EGRESS_READY} once it
 * has registered what the harness does not; a marker naming another runtime is
 * a snapshot's, and does not count.
 */
const LAUNCH = [
  'rt="$1"; cwd="$2"; shift 2',
  `n=0; while [ "$(cat ${EGRESS_READY} 2>/dev/null)" != "$rt" ]; do`,
  `  n=$((n+1)); if [ "$n" -gt ${Math.ceil(EGRESS_WAIT_MS / 100)} ]; then`,
  '    echo "the sandbox never prepared this container\'s egress" >&2; exit 97',
  "  fi; sleep 0.1",
  "done",
  'cd "$cwd" || exit 98',
  'exec "$@"'
].join("\n");

/**
 * What a session's home starts as: root-owned in the image, so a session starts
 * from what the image says rather than from what an earlier one left.
 */
export const SESSION_SKELETON = "/etc/da/skel";

/** Where each session's home is made. */
const SESSION_HOMES = `${AGENT_HOME}/.harness/sessions`;

/**
 * The adapter a sandbox image serves. An image calls {@link serveSandboxDaemon}.
 *
 * Nothing is chowned: the daemon is already the agent (see
 * `serveSandboxDaemon`), and a chown as root follows a symlink the agent left
 * in a home to whatever file it names.
 */
export function sandboxAdapter(
  options: SandboxDaemonOptions,
  runtimeId: string
): ContainerAdapter {
  return withControlSession(
    sessionAdapter({
      driver: options.driver,
      spawn: nodeSessionSpawn({
        prefix: [
          ...DROP_DAEMON_CAPABILITY,
          "sh",
          "-c",
          LAUNCH,
          "sandbox-cli",
          runtimeId,
          SANDBOX_ROOT
        ],
        cwd: SANDBOX_ROOT
      }),
      fs: nodeSessionFs,
      homes: SESSION_HOMES,
      seedHome: (home) => seedHome(SESSION_SKELETON, home, SESSION_HOMES)
    })
  );
}

/**
 * Serve the daemon with the identity, secret and port the object started the
 * container with — as the agent, never root, holding {@link DAEMON_CAPABILITY}:
 * the image starts it through `setpriv` (see the README), and this refuses to
 * start otherwise.
 */
export function serveSandboxDaemon(
  options: SandboxDaemonOptions
): Promise<DaemonServer> {
  const uid = process.getuid?.();
  if (uid !== AGENT_UID || !holdsCapability(DAEMON_CAPABILITY))
    throw new Error(
      `the sandbox daemon runs as the agent (uid ${AGENT_UID}) holding net_bind_service, ` +
        `and this is uid ${uid}: start it through setpriv, as the README's ENTRYPOINT does`
    );
  const env = options.env ?? process.env;
  // `serveFromEnv` deletes it from the env it is given, and the CLI inherits
  // `process.env`: whatever env was given, the CLI gets no way to the daemon.
  if (env !== process.env) delete process.env[CONTAINER_ENV.token];
  const runtimeId = env[CONTAINER_ENV.runtimeId];
  if (!runtimeId)
    throw new Error(
      `${CONTAINER_ENV.runtimeId} is not set: the sandbox object starts this image`
    );
  return serveFromEnv(sandboxAdapter(options, runtimeId), env);
}

/** Whether this process's permitted set holds capability `bit`. */
function holdsCapability(bit: number): boolean {
  const permitted = /^CapPrm:\s*([0-9a-f]+)$/m.exec(
    readFileSync("/proc/self/status", "utf8")
  )?.[1];
  return (
    permitted !== undefined &&
    ((BigInt(`0x${permitted}`) >> BigInt(bit)) & 1n) === 1n
  );
}
