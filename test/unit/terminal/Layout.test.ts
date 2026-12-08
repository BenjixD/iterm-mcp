import { describe, expect, test } from '@jest/globals';
import { planLayout } from '../../../src/terminal/Layout.js';
import SessionManager from '../../../src/terminal/SessionManager.js';

describe('planLayout', () => {
  // A full-screen window on a laptop: 245 x 63 characters.
  const at = (w: number, prefer?: 'side' | 'bottom' | 'window') => planLayout(w, 245, 63, prefer);

  test('keeps up to four workers beside the orchestrator, stacked', () => {
    expect(at(1)).toMatchObject({ layout: 'side', strips: [1], workerColumns: 122, readable: true });
    expect(at(3)).toMatchObject({ layout: 'side', strips: [1, 1, 1], workerColumns: 122, workerRows: 20, orchestratorColumns: 122 });
    expect(at(4)).toMatchObject({ layout: 'side', strips: [1, 1, 1, 1], workerRows: 15 });
  });

  test('moves five or six workers below the orchestrator, in columns', () => {
    expect(at(5)).toMatchObject({ layout: 'bottom', strips: [2, 2, 1], workerColumns: 81, orchestratorColumns: 245 });
    expect(at(6)).toMatchObject({ layout: 'bottom', strips: [2, 2, 2], readable: true });
  });

  test('uses a new window when workers would not be readable here', () => {
    expect(at(8)).toMatchObject({ layout: 'window', readable: true });
    expect(at(12)).toMatchObject({ layout: 'window', strips: [3, 3, 3, 3] });
  });

  test('a small pane sends even two workers to a window', () => {
    expect(planLayout(2, 120, 40)).toMatchObject({ layout: 'window' });
  });

  test('honours a preferred layout, never a single strip of several cells', () => {
    expect(at(3, 'bottom')).toMatchObject({ layout: 'bottom', readable: true });
    expect(at(2, 'side').strips).toEqual([1, 1]);
  });

  test('rejects out-of-range worker counts', () => {
    expect(() => at(0)).toThrow('workers must be');
    expect(() => at(13)).toThrow('workers must be');
  });
});

describe('createWorkerPanes', () => {
  test('splits the orchestrator once, then strips, then cells, and reports sizes', async () => {
    const scripts: string[] = [];
    const runner = async (script: string) => {
      scripts.push(script);
      if (script.includes('columns of targetSession')) return 'ORCH|245|63\n';
      return 'W1|ORCH\nA|0|0|80x14\nB|0|1|80x14\nC|1|0|80x14\nD|1|1|80x14\nE|2|0|80x30\n';
    };
    const r = await new SessionManager(runner).createWorkerPanes({ workers: 5, sessionId: 'ORCH' });
    expect(r).toMatchObject({ layout: 'bottom', orchestratorSessionId: 'ORCH', readable: true });
    expect(r.workers.map(w => w.sessionId)).toEqual(['A', 'B', 'C', 'D', 'E']);
    const build = scripts[1];
    expect(build).toContain('tell orch to set c_0_0 to (split horizontally');
    expect(build).toContain('tell c_0_0 to set c_1_0 to (split vertically');
    expect(build).toContain('tell c_1_0 to set c_2_0 to (split vertically');
    expect(build).toContain('tell c_0_0 to set c_0_1 to (split horizontally');
    expect(build).not.toContain('c_2_1');
  });
});

describe('createWorkerPanes in a new window', () => {
  test('plans inside the new window once its size settles, not from the small pane', async () => {
    const scripts: string[] = [];
    let sizeReads = 0;
    const runner = async (script: string) => {
      scripts.push(script);
      if (script.includes('create window')) return 'NEW\n';
      if (script.includes('columns of targetSession')) {
        if (script.includes('"NEW"')) return ++sizeReads < 2 ? 'NEW|80|25\n' : 'NEW|245|63\n';
        return 'ORCH|122|31\n';
      }
      return 'W9|\nA|0|0|245x31\nB|1|0|245x31\nC|2|0|245x31\n';
    };
    const m = new SessionManager(runner);
    m.settlePollMs = 0;
    const r = await m.createWorkerPanes({ workers: 3, sessionId: 'ORCH' });
    expect(r).toMatchObject({ layout: 'window', readable: true });
    expect(r.orchestratorSessionId).toBeUndefined();
    const build = scripts[scripts.length - 1];
    expect(build).toContain('"NEW"');
    expect(build).toContain('tell c_0_0 to set c_1_0 to (split horizontally');
    expect(build).not.toContain('tell orch');
  });
});
