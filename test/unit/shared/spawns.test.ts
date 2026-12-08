import { describe, expect, test } from '@jest/globals';
import { countSpawns, recordSpawn } from '../../../src/shared/spawns.js';
import { buildTraceEntry } from '../../../src/mcp/trace.js';

describe('countSpawns', () => {
  test('counts what is spawned inside the call, across awaits, and nothing from outside', async () => {
    recordSpawn('ps');
    const counts = {};
    const value = await countSpawns(async () => {
      recordSpawn('osascript');
      await new Promise(resolve => setTimeout(resolve, 5));
      recordSpawn('osascript');
      recordSpawn('ps');
      return 'done';
    }, counts);
    expect(value).toBe('done');
    expect(counts).toEqual({ osascript: 2, ps: 1 });
  });

  test('concurrent calls are counted apart', async () => {
    const a = {};
    const b = {};
    await Promise.all([
      countSpawns(async () => { recordSpawn('osascript'); await new Promise(r => setTimeout(r, 5)); recordSpawn('osascript'); }, a),
      countSpawns(async () => { await new Promise(r => setTimeout(r, 2)); recordSpawn('osascript'); }, b),
    ]);
    expect(a).toEqual({ osascript: 2 });
    expect(b).toEqual({ osascript: 1 });
  });
});

describe('trace entry spawns', () => {
  test('carried when the call started processes, left out otherwise', () => {
    expect(buildTraceEntry('list_sessions', {}, 0, undefined, undefined, 5, 'P', { osascript: 1 }).spawns).toEqual({ osascript: 1 });
    expect('spawns' in buildTraceEntry('list_sessions', {}, 0, undefined, undefined, 5, 'P', {})).toBe(false);
    expect('spawns' in buildTraceEntry('list_sessions', {}, 0, undefined, undefined, 5, 'P')).toBe(false);
  });
});
