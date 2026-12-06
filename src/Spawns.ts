import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Counts the processes this server starts, so what a tool call costs can be
 * measured: osascript (one per AppleScript), ps, and the opencode CLI.
 * `countSpawns` runs a call and returns its counts; with ITERM_MCP_TRACE set,
 * each trace entry carries them (see Trace.ts).
 */

export type SpawnKind = 'osascript' | 'ps' | 'opencode';
export type SpawnCounts = Partial<Record<SpawnKind, number>>;

const current = new AsyncLocalStorage<SpawnCounts>();
const total: SpawnCounts = {};

export function recordSpawn(kind: SpawnKind): void {
  total[kind] = (total[kind] ?? 0) + 1;
  const counts = current.getStore();
  if (counts) counts[kind] = (counts[kind] ?? 0) + 1;
}

/** Everything spawned by this process so far. */
export function totalSpawns(): SpawnCounts {
  return { ...total };
}

/** Runs `fn` and returns its outcome with the spawns made inside it (including its async continuations). */
export async function countSpawns<T>(fn: () => Promise<T>): Promise<{ counts: SpawnCounts; value: T }>;
export async function countSpawns<T>(fn: () => Promise<T>, counts: SpawnCounts): Promise<T>;
export async function countSpawns<T>(fn: () => Promise<T>, into?: SpawnCounts): Promise<unknown> {
  if (into) return current.run(into, fn);
  const counts: SpawnCounts = {};
  const value = await current.run(counts, fn);
  return { counts, value };
}
