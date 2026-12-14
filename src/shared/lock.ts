/**
 * The project lock: a mkdir lock under the project folder that serializes
 * writers (task ids, task files, event-log appends, token files) across
 * processes; and withNamedLock, the same for async work (opening panes).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { sleep } from './sleep.js';

interface LockOptions {
  /** How long to wait for the lock before throwing. Default 15 s, longer than the 10 s after which a lock is stale, so a stale lock is recovered. Tests shorten it. */
  timeoutMs?: number;
}

/** A lock directory older than this is taken as left by a crashed process. */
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
 * again from inside `fn`. A lock directory older than LOCK_STALE_MS is removed
 * and taken over; waiting is bounded by `timeoutMs`, after which it throws.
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
      if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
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

/** A lock directory older than this is taken as left by a crashed process (held across a whole pane open, so longer than LOCK_STALE_MS). */
const NAMED_LOCK_STALE_MS = 60_000;
const NAMED_LOCK_TIMEOUT_MS = 70_000;

/**
 * Runs the async `fn` while holding the lock directory `lock`, so that processes (several CLI
 * calls at once) take turns. Same mkdir technique as withProjectLock, which cannot be used
 * here: it releases when `fn` returns, and this `fn` returns a promise. Not reentrant.
 */
export async function withNamedLock<T>(lock: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  const deadline = Date.now() + (options.timeoutMs ?? NAMED_LOCK_TIMEOUT_MS);
  mkdirSync(dirname(lock), { recursive: true });
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    try {
      mkdirSync(lock);
      break;
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs > NAMED_LOCK_STALE_MS) {
        const dead = `${lock}.stale-${process.pid}-${randomUUID()}`;
        renameSync(lock, dead);
        rmSync(dead, { recursive: true, force: true });
        continue;
      }
    } catch {
      continue; // released or taken over while we looked
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for the lock ${lock}`);
    await sleep(wait + Math.floor(Math.random() * wait));
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
