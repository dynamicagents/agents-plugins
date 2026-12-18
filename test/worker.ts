import { WorkerEntrypoint } from "cloudflare:workers";
import { echoAdapter } from "agents/harness/container/daemon";
import type { EgressRoute } from "agents/harness/container";
import {
  DEFAULT_INSTALL_PLAN,
  SandboxObjectBase,
  sandboxEgress,
  type SandboxEgressRule,
  type SandboxObjectConfig
} from "@dynamicagents/agents-harnesses/sandbox";
import {
  containerFor,
  fakeOf,
  withControlSession
} from "@dynamicagents/agents-harnesses/sandbox/testing";
// Its own subpath, not the plugin's: that brings core and Think into this Worker.
import { githubSandboxEgress } from "../src/repo-github/egress/index.js";

/**
 * The Worker under test.
 *
 * `@dynamicagents/agents-plugins` is a library, not a Worker, and this file carries no
 * plugin *composition*: that belongs to an app built on the package. The
 * sandboxes are here because `/computer` and `/repo-github` drive one, so the
 * only way to exercise them is to bind a sandbox over a fake container.
 */

/**
 * A sandbox over a fake container: agents-harnesses' real object, the real
 * daemon core with the echo adapter behind the control session, and `exec`
 * answered by a script a spec sets.
 */
export class TestSandboxDO extends SandboxObjectBase {
  protected override containerFor(ctx: DurableObjectState): Container {
    return containerFor(ctx.id, withControlSession(echoAdapter)).asContainer();
  }

  protected sandboxConfig(): SandboxObjectConfig {
    return {
      label: "test-sandbox",
      adapter: echoAdapter.id,
      instance: "lite",
      egress: {
        // This package declares no ambient `Env`, so `ctx.exports` is untyped here.
        entrypoint: (
          this.ctx.exports as unknown as {
            TestSandboxEgress: SandboxObjectConfig["egress"]["entrypoint"];
          }
        ).TestSandboxEgress,
        self: this.self(),
        rules: this.rules()
      },
      installPlan: { ...DEFAULT_INSTALL_PLAN, overrides: {} }
    };
  }

  protected self(): string {
    return "TEST_SANDBOX";
  }

  protected rules(): SandboxEgressRule[] {
    return [];
  }

  /** What the fake saw, for a spec to assert on. */
  fake() {
    const fake = fakeOf(this.ctx.id);
    return {
      execs: fake.execs.map((call) => call.cmd),
      httpHosts: [...fake.intercepts.keys()],
      httpsHosts: [...fake.httpsIntercepts.keys()]
    };
  }

  /** Answer `exec` calls whose joined command includes `match` with `stdout`. */
  answer(match: string, stdout: string, exitCode = 0): void {
    const previous = fakeOf(this.ctx.id).script;
    fakeOf(this.ctx.id).script = (call) =>
      call.cmd.join(" ").includes(match)
        ? { stdout, exitCode }
        : previous(call);
  }
}

/** GitHub's rule, as a sandbox running `sandboxRepoGit` carries it. */
const GITHUB_RULE = githubSandboxEgress({
  tokenBinding: "GITHUB_TOKEN",
  push: { repos: ["dynamicagents/plugins"], branches: ["coding/*"] }
});

/** The rules the test entrypoint serves: every rule a test sandbox may carry. */
const TEST_RULES: readonly SandboxEgressRule[] = [GITHUB_RULE];

/** The same, carrying {@link GITHUB_RULE}. */
export class TestSandboxGitDO extends TestSandboxDO {
  protected override self(): string {
    return "TEST_SANDBOX_GIT";
  }

  protected override rules(): SandboxEgressRule[] {
    return [GITHUB_RULE];
  }
}

/** The entrypoint a sandbox's routes are handed to. */
export class TestSandboxEgress extends WorkerEntrypoint<
  Cloudflare.Env,
  { routes: readonly EgressRoute[] }
> {
  override fetch(request: Request): Promise<Response> {
    return sandboxEgress(
      request,
      this.ctx.props.routes,
      this.env as Record<string, unknown>,
      TEST_RULES
    );
  }
}

export default {
  fetch: () => new Response("da-plugins test host", { status: 200 })
} satisfies ExportedHandler<Cloudflare.Env>;
