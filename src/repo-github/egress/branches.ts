/**
 * Branch names a push must never target, whatever the model believes.
 *
 * The egress's, because it refuses a credentialed push to one as well as
 * `repo_push` does, and `/repo-github/egress` reaches nothing outside this
 * directory. `../url.ts` re-exports it for the plugin's tools, so the two
 * guards read one list.
 */
export const PROTECTED_BRANCHES = new Set([
  "main",
  "master",
  "trunk",
  "develop"
]);
