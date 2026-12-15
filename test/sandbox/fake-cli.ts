import type { SessionFs } from "../../src/sandbox/daemon/session-adapter.js";

/**
 * What the fake CLIs (`./fake-claude.ts`, `./fake-codex.ts`) share: the disk
 * they run on, the holds a spec releases, and the record of what they did.
 */

/** The disk of one container: gone when the container is. */
export class MemoryFs implements SessionFs {
  readonly #files = new Map<string, { data: Uint8Array; mtimeMs: number }>();
  /** A write's time: workerd's clock stands still between I/O. */
  #clock = 1;
  /** Text the next read of a path containing `match` finds appended first. */
  #grow: { match: string; text: string } | undefined;

  /**
   * Append `text` to the next file read whose path contains `match`, as it is
   * read: a CLI writing between the reader's `stat` and its `read`.
   */
  growNextRead(match: string, text: string): void {
    this.#grow = { match, text };
  }

  async files(dir: string): Promise<string[]> {
    return this.under(dir);
  }

  /** {@link files}, at once: what the fake CLI reads its own home with. */
  under(dir: string): string[] {
    return [...this.#files.keys()].filter((path) => path.startsWith(`${dir}/`));
  }

  async stat(path: string): Promise<{ size: number; mtimeMs: number } | null> {
    const file = this.#files.get(path);
    return file ? { size: file.data.length, mtimeMs: file.mtimeMs } : null;
  }

  async read(path: string, from = 0): Promise<Uint8Array> {
    const grow = this.#grow;
    if (grow && path.includes(grow.match)) {
      this.#grow = undefined;
      await this.write(path, `${this.text(path) ?? ""}${grow.text}`);
    }
    const file = this.#files.get(path);
    if (!file) throw new Error(`ENOENT: ${path}`);
    return file.data.slice(from);
  }

  async write(
    path: string,
    data: Uint8Array | string,
    offset = 0
  ): Promise<void> {
    const bytes =
      typeof data === "string" ? new TextEncoder().encode(data) : data;
    const was = this.#files.get(path)?.data ?? new Uint8Array();
    const next = new Uint8Array(offset + bytes.length);
    next.set(was.subarray(0, Math.min(offset, was.length)));
    next.set(bytes, offset);
    this.#files.set(path, { data: next, mtimeMs: this.#clock++ });
  }

  async rm(path: string): Promise<void> {
    for (const key of [...this.#files.keys()])
      if (key === path || key.startsWith(`${path}/`)) this.#files.delete(key);
  }

  /** `path` as text, or `null`. */
  text(path: string): string | null {
    const file = this.#files.get(path);
    return file ? new TextDecoder().decode(file.data) : null;
  }
}

/** What one turn found in the home and the argv, as the model would have. */
export interface TurnSeen {
  /** The lines it took, the lead first. */
  lines: string[];
  soul: string | null;
  servers: string[];
  skills: string[];
  /** Memory files by path, or `null` with memory off. */
  memory: Record<string, string> | null;
  /** Earlier entries of the conversation, when this process resumed one. */
  history: number;
}

/** Everything the CLI was asked and did, across every container of one sandbox. */
export interface CliRecord {
  /** Each process, and the conversation it was asked to resume. */
  spawns: {
    argv: string[];
    env: Record<string, string>;
    home: string;
    resumed?: string;
  }[];
  turns: TurnSeen[];
  /** Each interrupt: Claude's names whether queued lines go too, and Codex's which thread it stopped. */
  interrupts: { cancelQueued?: boolean; agent?: boolean }[];
  /** Each compaction, with the instructions its prompt carried, or `null` for the CLI's own. */
  compactions: { instructions: string | null }[];
  /** Processes that exited, and how. */
  exits: { code: number | null; stderr: string }[];
  /** Codex's memory consolidations, which a memory folder unlike its baseline starts. */
  consolidations: number;
}

export function emptyRecord(): CliRecord {
  return {
    spawns: [],
    turns: [],
    interrupts: [],
    compactions: [],
    exits: [],
    consolidations: 0
  };
}

/** A tool or a result held until the spec releases its name. */
export class Holds {
  readonly #waiting = new Map<string, () => void>();
  readonly #released = new Set<string>();

  until(name: string): Promise<void> {
    if (this.#released.has(name)) return Promise.resolve();
    return new Promise((resolve) => this.#waiting.set(name, resolve));
  }

  /** Whether something waits on `name` now. */
  holding(name: string): boolean {
    return this.#waiting.has(name);
  }

  release(name: string): void {
    this.#released.add(name);
    this.#waiting.get(name)?.();
    this.#waiting.delete(name);
  }
}
