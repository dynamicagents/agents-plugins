/**
 * `@dynamicagents/agents-plugins/repo-github/egress`: GitHub's egress rule for a
 * sandbox, without the `repo` plugin.
 *
 * What a CLI harness's container takes from this package. `githubSandboxEgress`
 * keeps the token on the Worker side of a sandbox's GitHub traffic, and holds
 * every credentialed push to what `repo_push` allows. `/repo-github` re-exports
 * all of it beside the plugin, but the plugin is written against Think, so
 * importing the rule from there puts Think's module graph in a CLI agent's build.
 * From here the graph is agents-harnesses' `/sandbox/client` and nothing else.
 *
 * The export check holds it there: this directory is the subpath's own, and
 * nothing in it may reach a file outside it.
 */
export {
  GITHUB_TOKEN_PLACEHOLDER,
  githubPlaceholder,
  githubSandboxEgress,
  ownerTokenVariable,
  type GitHubSandboxEgressOptions,
  type GitPushPolicy
} from "./sandbox-egress.js";
