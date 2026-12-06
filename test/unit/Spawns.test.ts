// @ts-nocheck
import { describe, expect, test } from '@jest/globals';
import { countSpawns, recordSpawn, totalSpawns } from '../../src/Spawns.js';
import { buildTraceEntry } from '../../src/Trace.js';

describe('countSpawns', () => {
  test('counts what is spawned inside the call, across awaits, and nothing from outside', async () => {
    recordSpawn('ps');
    const { counts, value } = await countSpawns(async () => {
      recordSpawn('osascript');
      await new Promise(resolve => setTimeout(resolve, 5));
      recordSpawn('osascript');
      recordSpawn('ps');
      return 'done';
    });
    expect(value).toBe('done');
    expect(counts).toEqual({ osascript: 2, ps: 1 });
  });

  test('concurrent calls are counted apart, and the total adds them up', async () => {
    const before = totalSpawns().osascript ?? 0;
    const [a, b] = await Promise.all([
      countSpawns(async () => { recordSpawn('osascript'); await new Promise(r => setTimeout(r, 5)); recordSpawn('osascript'); }),
      countSpawns(async () => { await new Promise(r => setTimeout(r, 2)); recordSpawn('osascript'); }),
    ]);
    expect(a.counts).toEqual({ osascript: 2 });
    expect(b.counts).toEqual({ osascript: 1 });
    expect(totalSpawns().osascript).toBe(before + 3);
  });

  test('counts into a given object, for callers that report them later', async () => {
    const into = {};
    await countSpawns(async () => recordSpawn('opencode'), into);
    expect(into).toEqual({ opencode: 1 });
  });
});

describe('trace entry spawns', () => {
  test('carried when the call started processes, left out otherwise', () => {
    expect(buildTraceEntry('list_sessions', {}, 0, undefined, undefined, 5, 'P', { osascript: 1 }).spawns).toEqual({ osascript: 1 });
    expect('spawns' in buildTraceEntry('list_sessions', {}, 0, undefined, undefined, 5, 'P', {})).toBe(false);
    expect('spawns' in buildTraceEntry('list_sessions', {}, 0, undefined, undefined, 5, 'P')).toBe(false);
  });
});
