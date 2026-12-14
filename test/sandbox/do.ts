import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { makeDoHelpers } from "@dynamicagents/agents-core/testing";
import type { HarnessEvent } from "@dynamicagents/agents-core";
import type {
  TestIdentity,
  TestSandboxDO,
  TestSandboxGitDO,
  TestSandboxHttpsDO,
  TestSessionDO
} from "../worker.js";
import { sessionSandboxName } from "../../src/sandbox/name.js";

// Cast, because this package generates no ambient `Env` (the devkit's
// runtime-types checker, in `npm run types:check`, fails one); the bindings are
// in `wrangler.jsonc`.
const bindings = env as unknown as {
  TEST_SANDBOX: DurableObjectNamespace<TestSandboxDO>;
  TEST_SANDBOX_HTTPS: DurableObjectNamespace<TestSandboxHttpsDO>;
  TEST_SANDBOX_GIT: DurableObjectNamespace<TestSandboxGitDO>;
  TEST_SESSION: DurableObjectNamespace<TestSessionDO>;
  // The same surface as `TestSessionDO`, over Codex's driver and fake.
  TEST_CODEX_SESSION: DurableObjectNamespace<TestSessionDO>;
  TEST_IDENTITY: DurableObjectNamespace<TestIdentity>;
};

/** A fresh sandbox per test, over its own fake container. */
export const { freshStub: freshSandbox } = makeDoHelpers<TestSandboxDO>(
  bindings.TEST_SANDBOX
);
export const { freshStub: freshHttpsSandbox } =
  makeDoHelpers<TestSandboxHttpsDO>(bindings.TEST_SANDBOX_HTTPS);
export const { freshStub: freshGitSandbox } = makeDoHelpers<TestSandboxGitDO>(
  bindings.TEST_SANDBOX_GIT
);

/** Which CLI a session sandbox runs: each binds its own test object. */
export type TestCli = "claude-code" | "codex";

/**
 * A session sandbox for a fresh identity and context, named as a step agent's
 * harness names it, with the identity it reports to.
 */
export async function freshSession(
  label: string,
  cli: TestCli = "claude-code"
) {
  const identityName = `identity:${label}:${crypto.randomUUID()}`;
  const contextId = `context:${crypto.randomUUID()}`;
  const reportTo = { binding: "TEST_IDENTITY", name: identityName };
  const name = await sessionSandboxName(reportTo, contextId);
  const stub = (
    cli === "codex" ? bindings.TEST_CODEX_SESSION : bindings.TEST_SESSION
  ).getByName(name);
  const identity = await getAgentByName(bindings.TEST_IDENTITY, identityName);
  return {
    stub,
    identity,
    name,
    contextId,
    reportTo,
    submit: (text: string, operationId: string) =>
      stub.submit(
        contextId,
        { parts: [{ type: "text", text }] },
        { operationId, reportTo }
      ),
    /**
     * Every event the session holds, as plain values: the stub's mapping of
     * their JSON is too deep for the checker.
     */
    events: async (): Promise<HarnessEvent[]> =>
      (await stub.events({ after: 0 })) as unknown as HarnessEvent[],
    /** Every event the identity was pushed, in order. */
    pushed: async (): Promise<HarnessEvent[]> =>
      (
        (await identity.logged("pushes")) as {
          events: HarnessEvent[];
        }[]
      ).flatMap((push) => push.events)
  };
}

/** Poll until `check` holds, for what the harness settles from its own alarm. */
export async function eventually<T>(
  read: () => Promise<T>,
  check: (value: T) => boolean,
  ms = 10_000
): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (check(value) || Date.now() > until) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
