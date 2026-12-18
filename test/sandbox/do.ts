import { env } from "cloudflare:workers";
import { makeDoHelpers } from "@dynamicagents/agents-core/testing";
import type { TestSandboxDO, TestSandboxGitDO } from "../worker.js";

// Cast, because this package generates no ambient `Env` (the devkit's
// runtime-types checker, in `npm run types:check`, fails one); the bindings are
// in `wrangler.jsonc`.
const bindings = env as unknown as {
  TEST_SANDBOX: DurableObjectNamespace<TestSandboxDO>;
  TEST_SANDBOX_GIT: DurableObjectNamespace<TestSandboxGitDO>;
};

/** A fresh sandbox per test, over its own fake container. */
export const { freshStub: freshSandbox } = makeDoHelpers<TestSandboxDO>(
  bindings.TEST_SANDBOX
);
export const { freshStub: freshGitSandbox } = makeDoHelpers<TestSandboxGitDO>(
  bindings.TEST_SANDBOX_GIT
);
