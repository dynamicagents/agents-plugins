/**
 * What the devkit checkers read here, a section per checker.
 *
 * The checkers themselves are the `@dynamicagents/devkit` devDependency; its
 * README is the home of what each one fails on and of every key below. This file is only what is this package's.
 */
export default {
  references: {
    scan: ["src", "test", "scripts"],

    // `AGENTS.md` is in. It documents the `{@link file://…}` convention, so one
    // path in it is the example rather than a reference, and that one is allowed
    // below; every other pointer in it is into this package and is exactly the
    // kind that rots.
    loose: ["README.md", "AGENTS.md", "wrangler.jsonc"],

    /**
     * Paths that are deliberately not this package's, with the reason.
     *
     * Add to this only for a path that genuinely lives elsewhere, or is the
     * example rather than a reference. Never to silence a path that has simply
     * gone stale: that one is the finding.
     */
    external: new Map([
      [
        "../path/to.ts",
        "the shape of a `{@link file://…}` pointer, in the comment rule that teaches it"
      ],
      [
        "src/agents/coder/agent.ts",
        "a consumer's layout, naming the file a README example would go in"
      ]
    ])
  },

  exports: {
    /**
     * The subpaths a subpath may reach besides its own, by declaration. Its
     * presence is what turns the own-directory rule on for this package, and
     * no plugin here reaches another's.
     *
     * `/computer` and `/repo-github` build on a sandbox through
     * agents-harnesses' `/sandbox/client`, which holds what reaches a sandbox
     * from outside its object and never the object, so a bundle holding only
     * their tools carries no container backend.
     *
     * `/repo-github/egress` needs no entry, and must never get one. Its
     * directory is inside `/repo-github`'s, so the plugin reaches it as its
     * own, while it reaches nothing of the plugin's: that is what keeps Think
     * out of a CLI harness's container, which imports it alone.
     */
    buildsOn: {},

    /**
     * A root barrel re-exports every plugin, so importing one would pull in all
     * of them, which is the exact promise this package makes.
     */
    forbidRootExport: true
  },

  linkLocal: {
    /** Checkouts this package builds against. A missing one is an error. */
    siblings: ["agents-core", "agents-harnesses"],

    /**
     * Packed too when present, skipped when not.
     *
     * `g2a-protocol` is core's own dependency rather than this package's,
     * nothing here imports it, so it normally arrives transitively from the
     * registry. But a local core built against an unpublished protocol change
     * needs that change installed too, or the tarball resolves the published
     * copy and the two disagree.
     */
    optional: ["g2a-protocol"]
  }
};
