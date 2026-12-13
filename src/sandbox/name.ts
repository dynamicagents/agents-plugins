/**
 * Which sandbox a caller reaches: its name, and how a parent hands it to a
 * sub-agent.
 *
 * One sandbox is one container: one repository a caller works in, keyed on
 * that repository, or one context an identity's session runs, keyed on the
 * context ({@link sessionSandboxName}). A module of its own, with no imports,
 * because every path into a sandbox — a plugin's tools, a host's shell, a
 * sub-agent's `prepare` — must spell it the same way.
 */

/**
 * The Durable Object name for one caller's sandbox for one repository.
 *
 * A pipe rather than a slash, so the caller half cannot forge a repository
 * boundary by containing one. `repo` may be a sentinel rather than a
 * repository, such as a scratchpad or a session, as long as no caller could
 * clone something that collides with it. Undefined is the window before a task has
 * chosen one, which resolves to a caller-level sandbox nothing works in.
 */
export function sandboxName(callerKey: string, repo?: string): string {
  return repo ? `${callerKey}|${repo}` : `${callerKey}|<unassigned>`;
}

/**
 * The `repo` a {@link sandboxName} was given: `owner/repo` or a sentinel, and
 * `undefined` for a caller-level sandbox or a name this did not make. For a
 * sandbox that answers something per repository from its own name, the one
 * thing it knows about itself before its storage is read.
 *
 * After the last pipe, because a caller key may hold one and a repository or a
 * sentinel never does.
 */
export function sandboxRepoOf(name: string): string | undefined {
  const at = name.lastIndexOf("|");
  const repo = at === -1 ? "" : name.slice(at + 1);
  return repo === "" || repo === "<unassigned>" ? undefined : repo;
}

/** The key a parent's `prepare` puts a sub-agent's sandbox name under, in its `runtime()`. */
export const SANDBOX_RUNTIME_KEY = "sandboxName";

/**
 * A parent-resolved sandbox name, read off a sub-agent's `runtime()`.
 * `undefined` for anything else: a parent has no runtime, and falls back to its
 * own name.
 */
export function sandboxNameFromRuntime(runtime: unknown): string | undefined {
  const value = (runtime as Record<string, unknown> | null | undefined)?.[
    SANDBOX_RUNTIME_KEY
  ];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** What a session's sandbox name carries in place of a repository. */
const SESSION_PREFIX = "session:";

/**
 * The Durable Object name of an identity's session for one context: a
 * {@link sandboxName} whose repository half is a sentinel no clone can be
 * named, `session:`, the identity's binding, and the context's SHA-256.
 * Hashed, because a context id is the caller's string, and a name is read back
 * in logs and URLs. The binding, because core names every step agent of one
 * caller alike, and two agent classes may share one session namespace.
 */
export async function sessionSandboxName(
  identity: { binding: string; name: string },
  contextId: string
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(contextId)
  );
  const hex = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return sandboxName(
    identity.name,
    `${SESSION_PREFIX}${identity.binding}:${hex}`
  );
}
