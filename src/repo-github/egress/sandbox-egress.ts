import {
  CREDENTIAL_HEADERS,
  type EgressCall,
  forward,
  type SandboxEgressRule
} from "@dynamicagents/agents-harnesses/sandbox/client";
import { PROTECTED_BRANCHES } from "./branches.js";

/**
 * GitHub from inside a sandbox, with the token on the Worker side: the
 * sandbox's egress rule for it.
 *
 * The harness intercepts `github.com` over HTTPS, and git's credential helper
 * answers with {@link GITHUB_TOKEN_PLACEHOLDER}. **Never an `insteadOf` onto a
 * placeholder host:** git reports the rewritten URL to whatever reads a remote
 * (`git remote get-url`, `git remote -v`), so `/repo` would take a checkout's
 * origin for a host it does not allow, and `gh` would find no GitHub remote. A
 * sandbox allowed the API intercepts `api.github.com` too, and gives `gh` the
 * placeholder as `GH_TOKEN`.
 *
 * The egress swaps the placeholder for the real token, so a process can *use*
 * GitHub as the deployment's account and never *read* the token. A request
 * that presents no placeholder goes out anonymous, as it would anywhere else.
 *
 * Any process in the container can present the placeholder, a model's own
 * shell included, so what `repo_push` refuses is refused here too, for every
 * credentialed push: a ref that is not a branch, a protected name, and the
 * repository's own default branch, which work reaches through a pull request.
 *
 * **One token per owner, for work that spans organizations.** A fine-grained
 * token reaches one resource owner only, so `tokenBinding` may be a binding per
 * owner, and the egress picks the one for the owner a request is about: the one
 * its git path names, else the one its API path names (`/repos/{owner}/…`,
 * `/orgs/{owner}/…`), else the one the placeholder it presented names. That last
 * is for a request whose path names no owner, GraphQL above all, and is why each
 * owner has a placeholder of its own ({@link githubPlaceholder}). An owner none
 * of those settles, or one with no binding, is refused rather than given some
 * other owner's token.
 *
 * Those placeholders route; they protect nothing. Any process in the container
 * can present any of them, exactly as it can present the one placeholder, so
 * every owner whose token a sandbox holds is reachable from it as the
 * deployment's account, and each wants the protection `../README.md` describes
 * under "Protect the repositories".
 */

/** What `GH_TOKEN` and git's credential helper hold. Shaped like a classic token, so nothing refuses it on shape. */
export const GITHUB_TOKEN_PLACEHOLDER = "ghp_" + "0".repeat(36);

/**
 * The placeholder that asks for `owner`'s token, where a request's path names no
 * owner. Shaped like {@link GITHUB_TOKEN_PLACEHOLDER}, `ghp_` and 36 hex
 * characters, so nothing refuses it on shape.
 *
 * Computed from the owner's name rather than chosen, so a host that sets one in
 * a process's environment and the egress that reads it agree without passing
 * anything between them. Not a secret and not a check: anyone can compute it,
 * which is fine for a value whose only job is to say which token a request
 * wants. FNV-1a rather than a cryptographic digest because it has to be
 * synchronous, and nothing here depends on it being hard to reverse.
 */
export function githubPlaceholder(owner: string): string {
  const name = new TextEncoder().encode(owner.toLowerCase());
  let hex = "";
  for (let round = 0; hex.length < 36; round++) {
    let hash = 0x811c9dc5 ^ round;
    for (const byte of name) {
      hash ^= byte;
      hash = Math.imul(hash, 0x01000193);
    }
    hex += (hash >>> 0).toString(16).padStart(8, "0");
  }
  return `ghp_${hex.slice(0, 36)}`;
}

/** Where git's own traffic goes. */
const GIT_HOST = "github.com";

/** The username GitHub expects beside a token in git's Basic auth. */
const GIT_USER = "x-access-token";

const API_HOST = "api.github.com";

/**
 * Where a credentialed git request may go, beyond what every push is held to.
 *
 * Checked on git's own requests only: anonymous traffic to GitHub is whatever
 * GitHub allows anyone. `repos` are `owner/repo`; `branches` are branch names,
 * a trailing `*` matching any suffix. A deletion is an update like any other,
 * so it is held to the same names.
 */
export interface GitPushPolicy {
  readonly repos: readonly string[];
  readonly branches: readonly string[];
}

export interface GitHubSandboxEgressOptions {
  /**
   * The `env` binding holding the token, read at the moment it is used and never
   * carried.
   *
   * Or a binding per owner, `{ owner: binding }`, for a sandbox whose work spans
   * organizations: each request gets the token of the owner it is about, and a
   * request about any other owner is refused. Owners are case-insensitive, as
   * GitHub's are.
   */
  tokenBinding: string | Readonly<Record<string, string>>;
  /** Absent: any repository and any work branch the token reaches. */
  push?: GitPushPolicy;
  /**
   * Intercept `api.github.com` as well, so `gh` works as the deployment's
   * account. Nothing here reads those requests, so GitHub alone bounds them:
   * `../README.md`, under "Protect the repositories", says how to set that up.
   */
  api?: boolean;
  /**
   * The owner `GH_TOKEN` asks for, where `tokenBinding` is a binding per owner and
   * the API is intercepted: one of those owners. `gh` sends `GH_TOKEN` on every
   * call, and the GraphQL ones name no owner in their path, so this is whose
   * account they act as. `GH_TOKEN_<OWNER>` holds each owner's own placeholder,
   * uppercase with `-` as `_`, for a call about another.
   *
   * Required there and refused anywhere else: with one token there is nothing to
   * choose.
   *
   * It sets the container's environment and nothing a request is served by, so
   * sandboxes that each name their own owner can share one entrypoint whose rule
   * names any of them.
   */
  defaultOwner?: string;
}

/** `tokenBinding`, read once: one binding, or one per lowercase owner and the placeholder that names each. */
type Tokens =
  | { readonly binding: string }
  | {
      readonly owners: ReadonlyMap<string, string>;
      readonly tags: ReadonlyMap<string, string>;
    };

/** The egress rule of a sandbox whose processes use GitHub. */
export function githubSandboxEgress(
  options: GitHubSandboxEgressOptions
): SandboxEgressRule {
  const api = options.api ?? false;
  const tokens = readTokens(options);
  return {
    name: "github",
    https: {
      [GIT_HOST]: `https://${GIT_HOST}`,
      ...(api ? { [API_HOST]: `https://${API_HOST}` } : {})
    },
    env: githubEnv(api, tokens, options.defaultOwner),
    handle: (call) => githubEgress(call, options, tokens)
  };
}

/**
 * The options' tokens, checked when the rule is built: a mistake here would
 * otherwise surface as a request refused, or sent as the wrong account, long
 * after the deployment that made it.
 */
function readTokens(options: GitHubSandboxEgressOptions): Tokens {
  const { tokenBinding, defaultOwner } = options;
  if (typeof tokenBinding === "string") {
    if (defaultOwner !== undefined)
      throw new Error(
        "githubSandboxEgress: defaultOwner chooses among a token per owner, and tokenBinding names one token"
      );
    return { binding: tokenBinding };
  }
  const owners = new Map<string, string>();
  // Seeded with the untagged placeholder, so an owner whose own collides with
  // it is refused as well; it is taken out again once every owner is read.
  const tags = new Map<string, string>([[GITHUB_TOKEN_PLACEHOLDER, ""]]);
  for (const [name, binding] of Object.entries(tokenBinding)) {
    const owner = name.toLowerCase();
    // GitHub's own rule for an owner, which is also what keeps each
    // `GH_TOKEN_<OWNER>` a name a shell can export.
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(owner))
      throw new Error(`githubSandboxEgress: ${name} is not a GitHub owner`);
    if (owners.has(owner))
      throw new Error(`githubSandboxEgress: ${owner} is given twice`);
    const tag = githubPlaceholder(owner);
    if (tags.has(tag))
      throw new Error(
        `githubSandboxEgress: ${owner}'s placeholder is another's, so it cannot route`
      );
    owners.set(owner, binding);
    tags.set(tag, owner);
  }
  tags.delete(GITHUB_TOKEN_PLACEHOLDER);
  if (owners.size === 0)
    throw new Error("githubSandboxEgress: tokenBinding names no owner");
  if (defaultOwner !== undefined && !owners.has(defaultOwner.toLowerCase()))
    throw new Error(
      `githubSandboxEgress: defaultOwner ${defaultOwner} has no token here; the owners are ${[...owners.keys()].join(", ")}`
    );
  if (options.api && defaultOwner === undefined)
    throw new Error(
      "githubSandboxEgress: with a token per owner and the API intercepted, defaultOwner says whose GH_TOKEN is"
    );
  return { owners, tags };
}

/**
 * The environment a sandbox gives its processes.
 *
 * In the environment rather than a gitconfig file because a session's home is
 * copied from the agent's when the session opens, so a `git config --global`
 * written afterwards never reaches it; an environment reaches every process.
 *
 * `GH_TOKEN` only with the API intercepted: otherwise `gh` would send the
 * placeholder to the real API, which refuses even a read anyone may make. With a
 * token per owner it names {@link GitHubSandboxEgressOptions.defaultOwner}, and
 * `GH_TOKEN_<OWNER>` names each owner. Git's helper stays the one untagged
 * placeholder, because every path git asks for names its owner.
 */
function githubEnv(
  api: boolean,
  tokens: Tokens,
  defaultOwner: string | undefined
): Record<string, string> {
  // `readTokens` has refused a token per owner with the API and no default.
  const gh = (): Record<string, string> =>
    "binding" in tokens || defaultOwner === undefined
      ? { GH_TOKEN: GITHUB_TOKEN_PLACEHOLDER }
      : {
          GH_TOKEN: githubPlaceholder(defaultOwner),
          ...Object.fromEntries(
            [...tokens.owners.keys()].map((owner) => [
              ownerTokenVariable(owner),
              githubPlaceholder(owner)
            ])
          )
        };
  return {
    ...(api ? gh() : {}),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `credential.https://${GIT_HOST}.helper`,
    // Answers `get` only; `store` and `erase` are no-ops that still exit 0.
    GIT_CONFIG_VALUE_0: `!f() { if test "$1" = get; then printf 'username=${GIT_USER}\\npassword=${GITHUB_TOKEN_PLACEHOLDER}\\n'; fi; }; f`
  };
}

/** Where `GH_TOKEN` for `owner` is: `GH_TOKEN_LOOPING_AI` for `looping-ai`. */
export function ownerTokenVariable(owner: string): string {
  return `GH_TOKEN_${owner.toUpperCase().replaceAll("-", "_")}`;
}

/** Anonymous unless a placeholder is presented; then the real token of the owner it is about, and for a push, what it may update. */
async function githubEgress(
  call: EgressCall,
  options: GitHubSandboxEgressOptions,
  tokens: Tokens
): Promise<Response> {
  const presented = presentsPlaceholder(
    call.request.headers.get("authorization"),
    tokens
  );
  const strip = (headers: Headers) => {
    for (const name of CREDENTIAL_HEADERS) headers.delete(name);
  };
  if (!presented) return forward(call, strip);

  const policy = options.push;
  const onGitHost = new URL(call.request.url).hostname === GIT_HOST;
  const git = onGitHost ? gitTarget(call.target.pathname) : undefined;
  // GitHub serves spellings of a git path that `gitTarget` does not read, and a
  // push it cannot read is one it cannot hold to the rules below, so what it
  // does not recognise never gets the token. Git LFS is on such a path: a
  // sandbox that needs it has to have it recognised first.
  if (onGitHost && !git) {
    return githubError(
      `this sandbox may use ${GIT_HOST} as the deployment's account for git alone, and ${call.target.pathname} is not a path git uses`,
      403
    );
  }

  let binding: string;
  let owner: string | undefined;
  if ("binding" in tokens) {
    binding = tokens.binding;
  } else {
    // The path before the placeholder: a git path and a REST path each name the
    // owner they are about, whichever placeholder came with them.
    owner = git
      ? git.repo.slice(0, git.repo.indexOf("/"))
      : (apiOwner(call.target.pathname) ?? presented.owner);
    const owned = owner === undefined ? undefined : tokens.owners.get(owner);
    if (owned === undefined) {
      const known = [...tokens.owners.keys()].join(", ");
      return githubError(
        owner === undefined
          ? `this request names no owner in its path, and its placeholder names none, so there is no knowing whose token it wants: this sandbox acts as the deployment's account for ${known} alone, through GH_TOKEN_<OWNER>`
          : `this sandbox acts as the deployment's account for ${known} alone, and ${owner} is none of them`,
        403
      );
    }
    binding = owned;
  }
  const token = call.env[binding];
  if (typeof token !== "string" || token === "") {
    return githubError(
      owner === undefined
        ? "no GitHub token is configured for this deployment, so nothing can be done as its account"
        : `no GitHub token is configured for ${owner}, so nothing can be done there as the deployment's account`,
      401
    );
  }
  let body: ReadableStream | undefined;
  if (git) {
    if (
      policy &&
      !policy.repos.some((repo) => repo.toLowerCase() === git.repo)
    ) {
      return githubError(
        `this sandbox may not use ${git.repo} as the deployment's account`,
        403
      );
    }
    if (git.service === "receive-pack" && call.request.method === "POST") {
      const [inspected, forwarded] = (
        call.request.body ?? new Blob().stream()
      ).tee();
      const refuse = (message: string, status: number) => {
        void forwarded.cancel().catch(() => undefined);
        return githubError(message, status);
      };
      const refs = await receivePackRefs(
        inspected,
        call.request.headers.get("content-encoding")
      ).catch(() => undefined);
      if (!refs || refs.length === 0) {
        return refuse("this push names no ref this egress can read", 400);
      }
      const defaultBranch = await defaultBranchOf(git.repo, token);
      if (defaultBranch === undefined) {
        return refuse(
          `could not read ${git.repo}'s default branch, so nothing was pushed: retry`,
          503
        );
      }
      const refused = refs.flatMap((ref) => {
        const why = refusal(ref, defaultBranch, policy);
        return why ? [`${ref} (${why})`] : [];
      });
      if (refused.length > 0) {
        return refuse(`this sandbox may not push ${refused.join(", ")}`, 403);
      }
      body = forwarded;
    }
  }
  return forward(
    call,
    (headers) => {
      strip(headers);
      headers.set(
        "authorization",
        githubAuthorization(presented.scheme, token)
      );
    },
    body
  );
}

/**
 * The owner a REST path is about, lowercase: `/repos/{owner}/…` and
 * `/orgs/{owner}/…`. Anything else, GraphQL among it, names none here.
 */
function apiOwner(pathname: string): string | undefined {
  const match = /^\/(?:repos|orgs)\/([^/]+)(?:\/|$)/.exec(pathname);
  return match?.[1]?.toLowerCase();
}

/** Why a push may not update `ref`, if it may not. */
function refusal(
  ref: string,
  defaultBranch: string,
  policy: GitPushPolicy | undefined
): string | undefined {
  if (!ref.startsWith("refs/heads/")) return "not a branch";
  const branch = ref.slice("refs/heads/".length);
  if (branch === defaultBranch)
    return "the repository's default branch: work reaches it through a pull request";
  if (PROTECTED_BRANCHES.has(branch)) return "a protected branch";
  if (policy && !branchAllowed(policy, branch))
    return `this sandbox may push ${policy.branches.join(", ")}`;
  return undefined;
}

/** `repo`'s default branch, as the token sees it; `undefined` when it cannot be read. */
async function defaultBranchOf(
  repo: string,
  token: string
): Promise<string | undefined> {
  try {
    const response = await fetch(`https://${API_HOST}/repos/${repo}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        // GitHub refuses a request with none.
        "user-agent": "dynamicagents-sandbox-egress"
      }
    });
    if (!response.ok) return undefined;
    const found = (await response.json()) as { default_branch?: unknown };
    return typeof found.default_branch === "string" && found.default_branch
      ? found.default_branch
      : undefined;
  } catch {
    return undefined;
  }
}

/** How an authorization header carried a placeholder, if it did. */
type Scheme = "bearer" | "basic";

/** A placeholder an authorization header carried: in which scheme, and the owner it names, if it names one. */
interface Presented {
  readonly scheme: Scheme;
  readonly owner?: string;
}

/**
 * Whether `value` presents a placeholder: Bearer/`token` as `gh` sends it, or
 * Basic `user:placeholder` as git does after a 401. The untagged one always
 * counts; an owner's, only where `tokens` has a token for that owner.
 */
function presentsPlaceholder(
  value: string | null,
  tokens: Tokens
): Presented | undefined {
  if (!value) return undefined;
  const [scheme = "", credential = ""] = value.trim().split(/\s+/, 2);
  const placeholder = (secret: string, as: Scheme): Presented | undefined => {
    if (secret === GITHUB_TOKEN_PLACEHOLDER) return { scheme: as };
    const owner = "tags" in tokens ? tokens.tags.get(secret) : undefined;
    return owner === undefined ? undefined : { scheme: as, owner };
  };
  switch (scheme.toLowerCase()) {
    case "bearer":
    case "token":
      return placeholder(credential, "bearer");
    case "basic": {
      let decoded: string;
      try {
        decoded = atob(credential);
      } catch {
        return undefined;
      }
      if (!decoded.includes(":")) return undefined;
      return placeholder(decoded.slice(decoded.indexOf(":") + 1), "basic");
    }
    default:
      return undefined;
  }
}

/** The real credential, in the scheme the placeholder came in. */
function githubAuthorization(presented: Scheme, token: string): string {
  return presented === "basic"
    ? `Basic ${btoa(`${GIT_USER}:${token}`)}`
    : `Bearer ${token}`;
}

/** A refusal in GitHub's error shape, which `gh` and git both print. */
function githubError(message: string, status: number): Response {
  return new Response(JSON.stringify({ message }), {
    status,
    headers: { "content-type": "application/json" }
  });
}

/** `owner/repo` of a smart-HTTP git path, and which service it asks for. */
export function gitTarget(
  pathname: string
):
  | { repo: string; service: "upload-pack" | "receive-pack" | undefined }
  | undefined {
  const match =
    /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(
      pathname
    );
  if (!match) return undefined;
  const [, owner = "", name = "", tail = ""] = match;
  const service = tail.endsWith("receive-pack")
    ? "receive-pack"
    : tail.endsWith("upload-pack")
      ? "upload-pack"
      : undefined;
  return { repo: `${owner}/${name}`.toLowerCase(), service };
}

/** Whether `branch` is one the policy allows. */
export function branchAllowed(policy: GitPushPolicy, branch: string): boolean {
  return policy.branches.some((pattern) =>
    pattern.endsWith("*")
      ? branch.startsWith(pattern.slice(0, -1))
      : branch === pattern
  );
}

/** A command list git would never send: thousands of refs fit well inside it. */
const COMMANDS_MAX_BYTES = 1 << 20;
/** pkt-line's own ceiling on one packet, its four length digits included. */
const PKT_MAX = 65520;

/**
 * The refs a `git-receive-pack` request updates, from its pkt-line commands.
 *
 * Each command is `<old> <new> <ref>`, the first carrying `\0<capabilities>`,
 * and the list ends at a flush packet; the pack follows. Only the list is read,
 * so a caller hands this one branch of a `tee()` and forwards the other: the
 * pack is never held in the Worker. git compresses the request body when it is
 * large, so a gzip body is inflated as it is read.
 *
 * Read as strictly as git reads it, since the refs this returns are the ones a
 * policy allows: a length is four hex digits, `0000` ends the list, and any
 * other packet shorter than its own length or past the ceiling is refused
 * rather than skipped. A ref is UTF-8, as git writes it.
 */
export async function receivePackRefs(
  body: ReadableStream<Uint8Array>,
  encoding: string | null
): Promise<string[]> {
  const reader = (
    encoding?.toLowerCase() === "gzip"
      ? body.pipeThrough(new DecompressionStream("gzip"))
      : body
  ).getReader();
  const ascii = new TextDecoder("latin1");
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const refs: string[] = [];
  let buffer = new Uint8Array(0);
  let read = 0;
  try {
    for (;;) {
      while (buffer.length >= 4) {
        const digits = ascii.decode(buffer.subarray(0, 4));
        if (!/^[0-9a-f]{4}$/i.test(digits))
          throw new Error(`not a pkt-line length: ${JSON.stringify(digits)}`);
        const length = Number.parseInt(digits, 16);
        if (length === 0) return refs;
        if (length < 4 || length > PKT_MAX)
          throw new Error(`a pkt-line of length ${length} is not a command`);
        if (buffer.length < length) break;
        const line = utf8.decode(buffer.subarray(4, length));
        buffer = buffer.subarray(length);
        const ref = line.split("\0", 1)[0]?.trim().split(" ")[2];
        if (ref) refs.push(ref);
      }
      const chunk = await reader.read();
      if (chunk.done) return refs;
      read += chunk.value.byteLength;
      if (read > COMMANDS_MAX_BYTES)
        throw new Error("the push's command list never ended");
      const next = new Uint8Array(buffer.length + chunk.value.byteLength);
      next.set(buffer);
      next.set(chunk.value, buffer.length);
      buffer = next;
    }
  } finally {
    // Not awaited: a tee branch's cancel settles only once the other branch is
    // cancelled or read to its end, and the caller does neither until this
    // returns.
    void reader.cancel().catch(() => undefined);
  }
}
