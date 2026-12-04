import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultHome } from './ProjectStore.js';

/**
 * Append-only, per-project log of worker events
 * ($ITERM_MCP_HOME/projects/<id>/events.jsonl), so a subscriber that comes
 * back after a restart can resume from its cursor without losing events.
 * Each entry has a sequence number that only grows within a project.
 */

export interface LoggedEvent {
  seq: number;
  eventId: string;
  name: string;
  /** ISO 8601. */
  timestamp: string;
  projectId: string;
  data: Record<string, unknown>;
}

/** Where a subscriber is: the last seq it has seen in each project. */
export type Positions = Record<string, number>;

/** The log is trimmed back to KEEP entries once it passes MAX. */
const MAX_ENTRIES = 5_000;
const KEEP_ENTRIES = 4_000;

export function encodeCursor(positions: Positions): string {
  return Buffer.from(JSON.stringify({ v: 1, p: positions })).toString('base64url');
}

/** Undefined for a cursor this server didn't mint. */
export function decodeCursor(cursor: string): Positions | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (parsed?.v !== 1 || typeof parsed.p !== 'object' || parsed.p === null) return undefined;
    const out: Positions = {};
    for (const [k, v] of Object.entries(parsed.p)) if (typeof v === 'number' && Number.isInteger(v) && v >= 0) out[k] = v;
    return out;
  } catch {
    return undefined;
  }
}

export default class EventLog {
  readonly home: string;
  private maxEntries: number;
  private keepEntries: number;

  constructor(home: string = defaultHome(), limits: { max?: number; keep?: number } = {}) {
    this.home = home;
    this.maxEntries = limits.max ?? MAX_ENTRIES;
    this.keepEntries = limits.keep ?? KEEP_ENTRIES;
  }

  file(projectId: string): string {
    return join(this.home, 'projects', projectId, 'events.jsonl');
  }

  /** Every entry still in the log, oldest first. Unreadable lines are skipped. */
  entries(projectId: string): LoggedEvent[] {
    const file = this.file(projectId);
    if (!existsSync(file)) return [];
    const out: LoggedEvent[] = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (typeof e?.seq === 'number') out.push(e);
      } catch {
        // A torn write; skip it.
      }
    }
    return out;
  }

  /** The seq of the newest entry, or 0 if there is none. */
  lastSeq(projectId: string): number {
    const all = this.entries(projectId);
    return all.length ? all[all.length - 1].seq : 0;
  }

  /** The seq of the oldest entry still kept, or undefined if the log is empty. */
  firstSeq(projectId: string): number | undefined {
    return this.entries(projectId)[0]?.seq;
  }

  /** Entries after `seq`. */
  after(projectId: string, seq: number): LoggedEvent[] {
    return this.entries(projectId).filter(e => e.seq > seq);
  }

  append(projectId: string, name: string, data: Record<string, unknown>, now = new Date()): LoggedEvent {
    const dir = join(this.home, 'projects', projectId);
    mkdirSync(dir, { recursive: true });
    const all = this.entries(projectId);
    const seq = (all.length ? all[all.length - 1].seq : 0) + 1;
    const entry: LoggedEvent = { seq, eventId: `${projectId}:${seq}`, name, timestamp: now.toISOString(), projectId, data };
    appendFileSync(this.file(projectId), JSON.stringify(entry) + '\n');
    if (all.length + 1 > this.maxEntries) {
      const kept = [...all, entry].slice(-this.keepEntries);
      const tmp = `${this.file(projectId)}.${process.pid}.tmp`;
      writeFileSync(tmp, kept.map(e => JSON.stringify(e)).join('\n') + '\n');
      renameSync(tmp, this.file(projectId));
    }
    return entry;
  }

  /**
   * Where to start reading for a subscriber that resumes from `positions`:
   * the seq to read after in each project, and whether events it hasn't
   * seen are gone (trimmed, older than maxAgeMs, or the log was reset).
   */
  resume(projectIds: string[], positions: Positions, maxAgeMs?: number, now = Date.now()): { start: Positions; truncated: boolean } {
    const start: Positions = {};
    let truncated = false;
    for (const id of projectIds) {
      const all = this.entries(id);
      const last = all.length ? all[all.length - 1].seq : 0;
      let from = positions[id] ?? 0;
      if (from > last) {
        // The log is behind the cursor: it was deleted or reset.
        from = 0;
        truncated = true;
      }
      const first = all[0]?.seq;
      if (first !== undefined && from < first - 1) {
        from = first - 1;
        truncated = true;
      }
      if (maxAgeMs !== undefined) {
        const floor = now - maxAgeMs;
        const tooOld = all.filter(e => e.seq > from && Date.parse(e.timestamp) < floor);
        if (tooOld.length) {
          from = tooOld[tooOld.length - 1].seq;
          truncated = true;
        }
      }
      start[id] = from;
    }
    return { start, truncated };
  }
}
