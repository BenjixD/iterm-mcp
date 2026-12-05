import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { defaultHome } from './ProjectStore.js';

/**
 * Append-only, per-project log of worker events (written by WorkerMonitor) and
 * task.updated events (written by TaskStore)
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

export interface LockOptions {
  /** A lock directory older than this is taken as left by a crashed process. Default 10 s. */
  staleMs?: number;
  /** How long to wait for the lock before throwing. Default 15 s (longer than staleMs, so a stale lock is recovered). */
  timeoutMs?: number;
}

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 15_000;

/** Locks this process holds, with how many times it has entered each (the lock is reentrant). */
const held = new Map<string, number>();

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs `fn` while holding the project lock, `projectDir/tasks.lock/`, created
 * with mkdir so it is atomic across processes. The same process can take it
 * again from inside `fn`. A lock directory older than `staleMs` is removed and
 * taken over; waiting is bounded by `timeoutMs`, after which it throws.
 */
export function withProjectLock<T>(projectDir: string, fn: () => T, options: LockOptions = {}): T {
  const lock = join(projectDir, 'tasks.lock');
  const depth = held.get(lock);
  if (depth !== undefined) {
    held.set(lock, depth + 1);
    try {
      return fn();
    } finally {
      held.set(lock, (held.get(lock) ?? 1) - 1);
    }
  }
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const deadline = Date.now() + (options.timeoutMs ?? LOCK_TIMEOUT_MS);
  const token = `${process.pid}-${randomUUID()}`;
  const owner = join(lock, 'owner');
  mkdirSync(projectDir, { recursive: true });
  for (let wait = 2; ; wait = Math.min(wait * 2, 40)) {
    try {
      mkdirSync(lock);
      break;
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs > staleMs) {
        // Rename first: of several processes that find it stale, only one wins.
        const dead = `${lock}.stale-${token}`;
        renameSync(lock, dead);
        rmSync(dead, { recursive: true, force: true });
        continue;
      }
    } catch {
      continue; // released or taken over while we looked
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for the project lock ${lock}`);
    sleepSync(wait + Math.floor(Math.random() * wait));
  }
  try {
    writeFileSync(owner, token);
  } catch {
    // The lock exists; the owner file only guards the release.
  }
  held.set(lock, 1);
  try {
    return fn();
  } finally {
    held.delete(lock);
    try {
      // Only if it is still ours: it may have been taken over as stale while fn ran.
      if (!existsSync(owner) || readFileSync(owner, 'utf8') === token) rmSync(lock, { recursive: true, force: true });
    } catch {
      // Already gone.
    }
  }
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

/** What a log reader knows about a file it has read: the bytes up to `offset`, ending on a newline, hold `count` entries, the newest with seq `lastSeq`. */
interface Tail {
  /** The file's inode: a trim replaces the file, which invalidates this. */
  ino: number;
  offset: number;
  count: number;
  lastSeq: number;
}

function parseEntries(text: string): LoggedEvent[] {
  const out: LoggedEvent[] = [];
  for (const line of text.split('\n')) {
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

function readRange(fd: number, start: number, end: number): Buffer {
  const buf = Buffer.alloc(end - start);
  let got = 0;
  while (got < buf.length) {
    const n = readSync(fd, buf, got, buf.length - got, start + got);
    if (n === 0) break;
    got += n;
  }
  return buf.subarray(0, got);
}

export default class EventLog {
  readonly home: string;
  private maxEntries: number;
  private keepEntries: number;
  /** Per log file: how far this instance has read it, so a call parses only what was appended since. */
  private tails = new Map<string, Tail>();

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
    return parseEntries(readFileSync(file, 'utf8'));
  }

  /**
   * Reads the complete lines appended since the last call, and returns them
   * with the updated tail. Starts over from the first byte if the file was
   * replaced (trim) or is shorter than what was read. With nothing new it only
   * stats the file. Undefined if there is no log.
   */
  private advance(projectId: string): { tail: Tail; read: LoggedEvent[]; reset: boolean } | undefined {
    const file = this.file(projectId);
    let fd: number;
    try {
      fd = openSync(file, 'r');
    } catch {
      this.tails.delete(file);
      return undefined;
    }
    try {
      const { ino, size } = fstatSync(fd);
      let tail = this.tails.get(file);
      let reset = false;
      let chunk: Buffer | undefined;
      let from = 0;
      if (tail && tail.ino === ino && tail.offset <= size) {
        from = tail.offset;
        if (from > 0) {
          // The byte before the offset must still be a newline, or this is not the file we read.
          const bytes = readRange(fd, from - 1, size);
          if (bytes[0] === 0x0a) chunk = bytes.subarray(1);
        } else {
          chunk = readRange(fd, 0, size);
        }
      }
      if (!chunk) {
        tail = { ino, offset: 0, count: 0, lastSeq: 0 };
        reset = true;
        from = 0;
        chunk = readRange(fd, 0, size);
      }
      const end = chunk.lastIndexOf(0x0a) + 1;
      const read = end ? parseEntries(chunk.subarray(0, end).toString('utf8')) : [];
      const next: Tail = {
        ino,
        offset: from + end,
        count: tail!.count + read.length,
        lastSeq: read.length ? read[read.length - 1].seq : tail!.lastSeq,
      };
      this.tails.set(file, next);
      return { tail: next, read, reset };
    } finally {
      closeSync(fd);
    }
  }

  /** The seq of the newest entry, or 0 if there is none. */
  lastSeq(projectId: string): number {
    return this.advance(projectId)?.tail.lastSeq ?? 0;
  }

  /** The seq of the oldest entry still kept, or undefined if the log is empty. */
  firstSeq(projectId: string): number | undefined {
    return this.entries(projectId)[0]?.seq;
  }

  /**
   * Entries after `seq`. A caller that polls with the seq it last got reads
   * only the bytes appended since, and a poll with nothing new reads none.
   */
  after(projectId: string, seq: number): LoggedEvent[] {
    const before = this.tails.get(this.file(projectId));
    const r = this.advance(projectId);
    if (!r) return [];
    // Everything before the old offset has a seq at or below before.lastSeq.
    if (r.reset || (before && seq >= before.lastSeq)) return r.read.filter(e => e.seq > seq);
    return this.entries(projectId).filter(e => e.seq > seq);
  }

  append(projectId: string, name: string, data: Record<string, unknown>, now = new Date()): LoggedEvent {
    const dir = join(this.home, 'projects', projectId);
    // Reading the last seq and appending must not interleave with another process.
    return withProjectLock(dir, () => {
      const known = this.advance(projectId)?.tail;
      const seq = (known?.lastSeq ?? 0) + 1;
      const entry: LoggedEvent = { seq, eventId: `${projectId}:${seq}`, name, timestamp: now.toISOString(), projectId, data };
      appendFileSync(this.file(projectId), JSON.stringify(entry) + '\n');
      if ((known?.count ?? 0) + 1 > this.maxEntries) {
        const kept = this.entries(projectId).slice(-this.keepEntries);
        const tmp = `${this.file(projectId)}.${process.pid}.tmp`;
        writeFileSync(tmp, kept.map(e => JSON.stringify(e)).join('\n') + '\n');
        renameSync(tmp, this.file(projectId));
        this.tails.delete(this.file(projectId));
      }
      return entry;
    });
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
