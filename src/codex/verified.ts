/**
 * The Codex version this package's driver and egress rule were last verified
 * against, and the one a deployment's image pins.
 *
 * Both are written against that version's app-server and its traffic: the
 * JSON-RPC it speaks, the config keys it reads, the paths it calls. The probe's
 * capture, `test/fixtures/codex-probe-capture.json`, is that traffic, recorded,
 * and the specs read it.
 *
 * Written by `npm run probe:codex -- --record`, never by hand: the value and
 * the capture move together. AGENTS.md's "Updating Codex" is the procedure.
 */
export const VERIFIED_CODEX_VERSION = "0.177.4";
