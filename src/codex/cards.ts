import {
  clipEntryBody,
  type ArtifactEntryDetail,
  type ChecklistItem,
  type EntrySection
} from "@dynamicagents/agents-core/artifacts";

/**
 * A Codex session's items as cards on its transcript: the only place in
 * `/codex` that knows what each item is.
 *
 * An item's start and its completion are two cards sharing the item's id as
 * their `ref`, and the transcript folds the second into the first, as
 * `/claude-code`'s tool calls and results do. Both are pure functions of the
 * item as its notification carries it. Every section is clipped here, before
 * the note is persisted: see core's `ENTRY_SECTION_MAX_CHARS`.
 */

/** A note's text and its card. */
export interface Card {
  text: string;
  detail: ArtifactEntryDetail;
}

/** The most of a summary line a card's head shows. */
const SUMMARY_MAX_CHARS = 120;
/** The most of a path's end a card's head keeps. */
const PATH_SEGMENTS = 3;

/** One item, its fields untyped: the schema is Codex's. */
export type Item = Record<string, unknown> & { type?: unknown; id?: unknown };

/** The card an item's start makes, or nothing for an item that is not one. */
export function itemStartedCard(item: Item): Card | undefined {
  const ref = str(item.id);
  if (!ref) return undefined;
  const open = (
    title: string,
    text: string | undefined,
    sections: EntrySection[] = []
  ): Card => ({
    text: oneLine(text ?? "") || title,
    detail: {
      ref,
      status: "running",
      title,
      ...(sections.length > 0 ? { sections } : {})
    }
  });
  switch (item.type) {
    case "commandExecution": {
      const command = str(item.command) ?? "";
      return open("Shell", command, [section("Command", command, "code")]);
    }
    case "fileChange":
      return open("Update", paths(item), diffs(item));
    case "mcpToolCall": {
      const args = item.arguments;
      const body = args === undefined || args === null ? "" : json(args);
      return open(
        `${str(item.server) ?? "mcp"} · ${str(item.tool) ?? "tool"}`,
        firstString(args),
        body ? [section("Input", body, "code")] : []
      );
    }
    case "dynamicToolCall": {
      const args = item.arguments;
      const body = args === undefined || args === null ? "" : json(args);
      return open(
        str(item.tool) ?? "Tool",
        firstString(args),
        body ? [section("Input", body, "code")] : []
      );
    }
    case "webSearch":
      return open("Web Search", str(item.query));
    case "collabAgentToolCall":
      return open(
        collabTitle(str(item.tool)),
        str(item.prompt) ?? receivers(item),
        str(item.prompt)
          ? [section("Prompt", str(item.prompt)!, "markdown")]
          : []
      );
    case "imageView":
      return open("View image", shortPath(str(item.path)));
    case "sleep":
      return open(
        "Sleep",
        typeof item.durationMs === "number"
          ? duration(item.durationMs)
          : undefined
      );
    default:
      return undefined;
  }
}

/** The card an item's completion makes, or nothing for an item that is not one. */
export function itemCompletedCard(item: Item): Card | undefined {
  const ref = str(item.id);
  if (!ref) return undefined;
  const done = (
    text: string,
    status: "ok" | "error" | undefined,
    sections: EntrySection[] = [],
    title?: string
  ): Card => ({
    text: oneLine(text) || title || "done",
    detail: {
      ref,
      ...(status ? { status } : {}),
      ...(title ? { title } : {}),
      ...(sections.length > 0 ? { sections } : {})
    }
  });
  switch (item.type) {
    case "commandExecution": {
      const output = str(item.aggregatedOutput) ?? "";
      const code = typeof item.exitCode === "number" ? item.exitCode : null;
      const ok = item.status === "completed" && (code === null || code === 0);
      return done(
        output || (code === null ? String(item.status) : `exit ${code}`),
        ok ? "ok" : "error",
        output ? [section("Output", output, "code")] : []
      );
    }
    case "fileChange":
      return done(
        paths(item) ?? "",
        item.status === "completed" ? "ok" : "error"
      );
    case "mcpToolCall": {
      const error = str(record(item.error).message);
      if (error || item.status === "failed")
        return done(error ?? "failed", "error", [
          section("Error", error ?? "failed", "text")
        ]);
      const text = mcpText(item.result);
      return done(
        text || "result",
        "ok",
        text ? [section("Result", text, "text")] : []
      );
    }
    case "dynamicToolCall":
      return done(
        String(item.status ?? "done"),
        item.success === false ? "error" : "ok"
      );
    case "webSearch":
      return done(str(item.query) ?? "searched", "ok");
    case "collabAgentToolCall":
      return done(
        receivers(item) ?? String(item.status ?? "done"),
        item.status === "failed" ? "error" : "ok"
      );
    case "imageView":
    case "sleep":
      return done(item.type === "sleep" ? "woke" : "viewed", "ok");
    case "plan":
      return done(
        "Plan",
        undefined,
        [section("Plan", str(item.text) ?? "", "markdown")],
        "Plan"
      );
    case "reasoning": {
      const summary = texts(item.summary);
      return done(
        "Thought",
        undefined,
        summary ? [section("Summary", summary, "markdown")] : [],
        "Thinking"
      );
    }
    case "contextCompaction":
      return done("Compacted the conversation", "ok", [], "Session");
    case "subAgentActivity":
      return done(
        `${str(item.agentPath) ?? "helper"} ${str(item.kind) ?? "active"}`,
        item.kind === "interrupted" ? "error" : undefined,
        [],
        "Agent"
      );
    default:
      return undefined;
  }
}

/** The plan Codex keeps for a turn, as a checklist card under one ref per turn. */
export function planCard(turnId: string, plan: unknown): Card {
  const items: ChecklistItem[] = [];
  for (const raw of Array.isArray(plan) ? plan : []) {
    const step = record(raw);
    const text = str(step.step);
    const state =
      step.status === "completed"
        ? "done"
        : step.status === "inProgress"
          ? "active"
          : "pending";
    if (text) items.push({ text, state });
  }
  const done = items.filter((item) => item.state === "done").length;
  const active = items.find((item) => item.state === "active");
  return {
    text: `${active ? `${active.text} · ` : ""}${done}/${items.length} done`,
    detail: { ref: `plan:${turnId}`, title: "Todos", checklist: items }
  };
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function oneLine(text: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  return line.length <= SUMMARY_MAX_CHARS
    ? line
    : `${line.slice(0, SUMMARY_MAX_CHARS - 1)}…`;
}

function shortPath(path: string | undefined): string | undefined {
  if (!path?.startsWith("/")) return path;
  const parts = path.split("/").filter(Boolean);
  return parts.length > PATH_SEGMENTS + 1
    ? `…/${parts.slice(-PATH_SEGMENTS).join("/")}`
    : path;
}

function section(
  label: string,
  body: string,
  format: EntrySection["format"]
): EntrySection {
  return { label, body: clipEntryBody(body), ...(format ? { format } : {}) };
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function firstString(value: unknown): string | undefined {
  return Object.values(record(value)).find(
    (field): field is string => typeof field === "string" && field !== ""
  );
}

function changes(item: Item): Record<string, unknown>[] {
  return (Array.isArray(item.changes) ? item.changes : []).map(record);
}

function paths(item: Item): string | undefined {
  const all = changes(item)
    .map((change) => shortPath(str(change.path)))
    .filter(Boolean);
  return all.length > 0 ? all.join(", ") : undefined;
}

function diffs(item: Item): EntrySection[] {
  const body = changes(item)
    .map(
      (change) => `@@ ${str(change.path) ?? ""} @@\n${str(change.diff) ?? ""}`
    )
    .join("\n");
  return body ? [section("Diff", body, "diff")] : [];
}

const COLLAB_TITLES: Record<string, string> = {
  spawnAgent: "Agent",
  sendInput: "Agent input",
  sendMessage: "Agent message",
  followupTask: "Agent follow-up",
  resumeAgent: "Agent resume",
  wait: "Wait for agents",
  closeAgent: "Agent close",
  interruptAgent: "Agent interrupt",
  listAgents: "Agents"
};

function collabTitle(tool: string | undefined): string {
  return (tool && COLLAB_TITLES[tool]) ?? "Agent";
}

function receivers(item: Item): string | undefined {
  const ids = Array.isArray(item.receiverThreadIds)
    ? item.receiverThreadIds.filter(
        (id): id is string => typeof id === "string"
      )
    : [];
  return ids.length > 0
    ? `${ids.length} agent${ids.length === 1 ? "" : "s"}`
    : undefined;
}

/** The text parts of an MCP result's content. */
function mcpText(result: unknown): string {
  const content = record(result).content;
  return (Array.isArray(content) ? content : [])
    .map((part) => str(record(part).text))
    .filter(Boolean)
    .join("\n");
}

/** A reasoning summary's parts, which arrive as strings or as `{ text }`. */
function texts(parts: unknown): string {
  return (Array.isArray(parts) ? parts : [])
    .map((part) => (typeof part === "string" ? part : str(record(part).text)))
    .filter(Boolean)
    .join("\n\n");
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
