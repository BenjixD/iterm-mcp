/** withNamedLock: a mkdir lock that makes processes take turns at async work (opening panes). */

import { mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { sleep } from './sleep.js';

interface LockOptions {
  /** How long to wait for the lock before throwing. Default 70 s, longer than the 60 s after which a lock is stale, so a stale lock is recovered. Tests shorten it. */
  timeoutMs?: number;
}

/** A lock directory older than this is taken as left by a crashed process (held across a whole pane open). */
const NAMED_LOCK_STALE_MS = 60_000;
const NAMED_LOCK_TIMEOUT_MS = 70_000;

/**
 * Runs the async `fn` while holding the lock directory `lock`, so that processes (several CLI
 * calls at once) take turns. Not reentrant.
 */
export async function withNamedLock<T>(lock: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  const deadline = Date.now() + (options.timeoutMs ?? NAMED_LOCK_TIMEOUT_MS);
  mkdirSync(dirname(lock), { recursive: true });
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw e;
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
