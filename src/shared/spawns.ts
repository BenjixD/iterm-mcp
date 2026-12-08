import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Counts the processes this server starts, so what a tool call costs can be
 * measured: osascript (one per AppleScript), ps, and the opencode CLI.
 * `countSpawns` runs a call and fills in its counts; with ITERM_MCP_TRACE set,
 * each trace entry carries them (see Trace.ts).
 */

export type SpawnKind = 'osascript' | 'ps' | 'opencode';
export type SpawnCounts = Partial<Record<SpawnKind, number>>;

const current = new AsyncLocalStorage<SpawnCounts>();

export function recordSpawn(kind: SpawnKind): void {
  const counts = current.getStore();
  if (counts) counts[kind] = (counts[kind] ?? 0) + 1;
}

/** Runs `fn`, adding the spawns made inside it (including its async continuations) to `into`. */
export function countSpawns<T>(fn: () => Promise<T>, into: SpawnCounts): Promise<T> {
  return current.run(into, fn);
}
