import type { Definition, MemoryFile } from "@dynamicagents/agents-core";
import type { NoteData } from "@dynamicagents/agents-core/subagent";

/**
 * What a session sandbox and the daemon in its container must spell
 * identically. Type imports only, because the daemon runs in Node and cannot
 * load anything that reaches `cloudflare:workers`.
 */

/** What a run starts from, as the sandbox serves it to the daemon. */
export interface RunPrelude {
  /** The Definition's version: a change respawns the CLI. */
  version: string;
  definition: Definition;
  /** `null` when the agent keeps no memory. */
  memory: MemoryFile[] | null;
  /** What a compaction keeps, in the deployment's words. */
  compactInstructions?: string;
}

/**
 * The key the session adapter's own raw events carry, which the sandbox reads
 * as a run's `text` or `note`. The harness passes a raw event to its listeners
 * and stores nothing of it.
 */
export const SESSION_EVENT = "da-session";

/** What a run said: for the person, once per `key`, or for its transcript. */
export type SessionEvent =
  | { kind: "text"; text: string; key: string }
  | { kind: "note"; note: NoteData; label: string };

/** `event` as a raw event's value. */
export function encodeSessionEvent(event: SessionEvent): {
  [key: string]: unknown;
} {
  const { kind, ...body } = event;
  return { [SESSION_EVENT]: kind, ...body };
}

/** The session event in a raw value, or `undefined` for anything else. */
export function readSessionEvent(value: unknown): SessionEvent | undefined {
  const raw = value as Record<string, unknown> | null;
  if (typeof raw !== "object" || raw === null) return undefined;
  if (
    raw[SESSION_EVENT] === "text" &&
    typeof raw.text === "string" &&
    typeof raw.key === "string"
  )
    return { kind: "text", text: raw.text, key: raw.key };
  const note = raw.note as Partial<NoteData> | null | undefined;
  if (
    raw[SESSION_EVENT] === "note" &&
    typeof raw.label === "string" &&
    typeof note?.key === "string" &&
    typeof note.text === "string"
  )
    return { kind: "note", note: note as NoteData, label: raw.label };
  return undefined;
}
