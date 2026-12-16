/**
 * Running a command in the container as the agent, or as another unprivileged
 * user of the image, and never as root.
 *
 * `ctx.container.exec(argv, { user })` changes the uid and keeps root's
 * capability set: a process started that way as `10001:10001` was measured with
 * `CapEff 0xabac35fb`, `CAP_DAC_OVERRIDE` and `CAP_SYS_PTRACE` among it. So
 * every host command goes through `setpriv`, which drops the inheritable and
 * bounding sets and changes identity in one step, and the image provides it
 * (util-linux).
 *
 * `setpriv` starts as root, so it is named by its absolute path and given no
 * environment of the caller's: a `PATH` or `LD_PRELOAD` would otherwise be
 * honoured as root before the drop. The command's environment is applied after
 * it, by `env -i`, which also clears whatever the container's own carries.
 *
 * So is its directory, by `env -C`, and never as the platform's `cwd`: a `cwd`
 * that does not exist fails the spawn, and the platform reports that as the
 * command not being found in the container (observed). A missing directory is
 * an answer — `/repo` probes a clone target before cloning into it — so it has
 * to arrive as one: `env` exits 125 and says which directory.
 */

/** The image's unprivileged user, which owns `/workspace` and runs the CLI. */
export const AGENT_UID = 10001;
export const AGENT_GID = 10001;
export const AGENT_HOME = "/home/agent";

/** An unprivileged user the image creates, which a command may run as. */
export interface SandboxUser {
  name: string;
  uid: number;
  gid: number;
  home: string;
}

/** {@link AGENT_UID}'s user. */
export const AGENT_USER: SandboxUser = {
  name: "agent",
  uid: AGENT_UID,
  gid: AGENT_GID,
  home: AGENT_HOME
};

const SETPRIV = "/usr/bin/setpriv";
const ENV = "/usr/bin/env";
/** Where the image's tools are. A command's own `env` may replace it. */
const USER_PATH =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** `argv`, run as the agent with no capabilities, in exactly {@link agentEnv}`(env)`, from `cwd` when given. */
export function asAgent(
  argv: readonly string[],
  env: Readonly<Record<string, string>> = {},
  cwd?: string
): string[] {
  return asUser(AGENT_USER, argv, env, cwd);
}

/**
 * `argv`, run as `user` with no capabilities, in exactly {@link userEnv}`(user, env)`,
 * from `cwd` when given. Never as root: a root uid or gid keeps the access its
 * ownership grants, root's private files included, whatever capabilities it
 * drops.
 */
export function asUser(
  user: SandboxUser,
  argv: readonly string[],
  env: Readonly<Record<string, string>> = {},
  cwd?: string
): string[] {
  if (argv.length === 0) throw new Error("asUser: an empty command");
  if (user.uid === 0 || user.gid === 0)
    throw new Error(
      `asUser: never root, and ${user.name} is ${user.uid}:${user.gid}`
    );
  return [
    SETPRIV,
    `--reuid=${user.uid}`,
    `--regid=${user.gid}`,
    "--init-groups",
    "--inh-caps=-all",
    "--bounding-set=-all",
    "--",
    ENV,
    "-i",
    ...(cwd ? ["-C", cwd] : []),
    ...Object.entries(userEnv(user, env)).map(
      ([name, value]) => `${name}=${value}`
    ),
    ...argv
  ];
}

/** The environment a command run {@link asAgent} expects of its user. */
export function agentEnv(
  extra: Readonly<Record<string, string>> = {}
): Record<string, string> {
  return userEnv(AGENT_USER, extra);
}

/** The environment a command run {@link asUser} expects of `user`. */
export function userEnv(
  user: SandboxUser,
  extra: Readonly<Record<string, string>> = {}
): Record<string, string> {
  return {
    HOME: user.home,
    USER: user.name,
    LOGNAME: user.name,
    PATH: USER_PATH,
    ...extra
  };
}

/** A shell string for `sh -c`, single-quoted so nothing in it is expanded. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
