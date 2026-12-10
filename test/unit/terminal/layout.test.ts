import { describe, expect, test } from '@jest/globals';
import { DEFAULT_LAYOUT_LIMITS, planJoin, planLayout } from '../../../src/terminal/layout.js';
import SessionManager from '../../../src/terminal/SessionManager.js';
import { newWindowScript } from '../../../src/terminal/sessionScripts.js';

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

  test('splits a pane that is too small for the preferred 80x12 as long as the hard floor holds', () => {
    // 2 workers below a 120x40 orchestrator: 59 columns each, under the 60 floor -> window.
    expect(planLayout(2, 130, 40)).toMatchObject({ layout: 'bottom', strips: [1, 1], workerColumns: 64, readable: false, acceptable: true });
    expect(planLayout(2, 120, 70)).toMatchObject({ layout: 'window', reason: expect.stringContaining('smaller than 60x10') });
    expect(planLayout(2, 160, 63)).toMatchObject({ layout: 'side', workerColumns: 79, readable: false, acceptable: true });
  });

  test('leaves a split when the orchestrator would drop under 80x20', () => {
    expect(planLayout(1, 200, 20)).toMatchObject({ layout: 'side', orchestratorRows: 20 });
    expect(planLayout(1, 200, 19)).toMatchObject({ layout: 'window', reason: expect.stringContaining('orchestrator under 80x20') });
  });

  test('more than the per-tab maximum goes to a window, and says why', () => {
    expect(planLayout(6, 245, 63).layout).toBe('bottom');
    expect(planLayout(7, 245, 63)).toMatchObject({ layout: 'window', reason: '7 workers would exceed 6 per tab' });
    expect(planLayout(7, 245, 63, undefined, { ...DEFAULT_LAYOUT_LIMITS, maxWorkersPerTab: 8 }).layout).not.toBe('window');
  });

  test('the floor is configurable', () => {
    expect(planLayout(2, 120, 70, undefined, { ...DEFAULT_LAYOUT_LIMITS, minWorkerColumns: 50 }).layout).not.toBe('window');
  });

  test('a forced window has no reason', () => {
    expect(planLayout(2, 245, 63, 'window')).toMatchObject({ layout: 'window' });
    expect(planLayout(2, 245, 63, 'window').reason).toBeUndefined();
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

describe('planJoin', () => {
  const pane = (sessionId: string, columns: number, rows: number) => ({ sessionId, columns, rows });

  test('splits the group pane into the shape that stays most readable', () => {
    // A 122x63 worker pane (the shrunken orchestrator's neighbour after a side split).
    expect(planJoin(2, [pane('A', 122, 63)], 1)).toMatchObject({ join: true, sessionId: 'A', stacked: true, workerRows: 20, readable: true });
    expect(planJoin(1, [pane('A', 200, 20)], 1)).toMatchObject({ join: true, stacked: false, workerColumns: 99 });
  });

  test('stacked group panes of one width share the space with the new ones', () => {
    // Two workers of 122x31 in a 63-row column; two more make four of 15 rows.
    expect(planJoin(2, [pane('A', 122, 31), pane('B', 122, 31)], 2)).toMatchObject({ join: true, stacked: true, workerRows: 15, workerColumns: 122, readable: true });
  });

  test('picks the roomiest pane of the group', () => {
    expect(planJoin(1, [pane('A', 100, 20), pane('B', 122, 40)], 2)).toMatchObject({ sessionId: 'B' });
  });

  test('accepts panes under 80x12 down to the 60x10 floor', () => {
    expect(planJoin(1, [pane('A', 100, 22)], 1)).toMatchObject({ join: true, workerRows: 10, readable: false });
    expect(planJoin(1, [pane('A', 100, 20)], 1)).toMatchObject({ join: false, reason: expect.stringContaining('smaller than 60x10') });
  });

  test('a seventh worker in the tab goes to a window', () => {
    expect(planJoin(2, [pane('A', 245, 63)], 5)).toEqual({ join: false, reason: '7 workers would exceed 6 per tab' });
    expect(planJoin(1, [pane('A', 245, 63)], 5)).toMatchObject({ join: true });
  });
});

describe('createWorkerPanes joining the group in the orchestrator tab', () => {
  const row = (win: string, tab: number, id: string) => `ROW\t${win}\t${tab}\t${id}\tpane\t/dev/ttys0\tfalse`;
  /** A fake iTerm: the listed panes, their sizes, and the scripts that were run. */
  function fake(panes: string[], sizes: Record<string, string>, cells = 'N1|0|1|122x20\nN2|0|2|122x20') {
    const scripts: string[] = [];
    const runner = async (script: string) => {
      scripts.push(script);
      if (script.includes('ROW')) return panes.join('\n') + '\n';
      if (script.includes('columns of targetSession')) {
        const id = Object.keys(sizes).find(k => script.includes(`"${k}"`))!;
        return `${id}|${sizes[id]}\n`;
      }
      if (script.includes('create window')) return 'NEW\n';
      return `W1|\n${cells}\n`;
    };
    return { scripts, manager: new SessionManager(runner) };
  }

  test('second launch from a 245x63 orchestrator adds to the existing worker pane, not the shrunken orchestrator', async () => {
    // After the first "side" split: orchestrator ORCH2 is 122x63, worker WK2 is 122x63.
    const { scripts, manager } = fake([row('1', 1, 'ORCH2'), row('1', 1, 'WK2')], { ORCH2: '122|63', WK2: '122|63' });
    const r = await manager.createWorkerPanes({ workers: 2, sessionId: 'ORCH2', workerPanes: ['WK2'] });
    expect(r).toMatchObject({ addedTo: 'WK2', layout: 'side', readable: true, measured: { sessionId: 'ORCH2', columns: 122, rows: 63 } });
    expect(r.reason).toBeUndefined();
    expect(scripts.some(s => s.includes('create window'))).toBe(false);
    expect(scripts[scripts.length - 1]).toContain('tell c_0 to set c_1 to (split horizontally');
  });

  test('ignores worker panes in other tabs and non-worker panes of the tab', async () => {
    const { scripts, manager } = fake([row('1', 1, 'ORCH3'), row('1', 1, 'USER3'), row('1', 2, 'WK3')], { ORCH3: '245|63' }, 'N1|0|0|122x63');
    const r = await manager.createWorkerPanes({ workers: 1, sessionId: 'ORCH3', workerPanes: ['WK3'] });
    expect(r).toMatchObject({ layout: 'side' });
    expect(r.addedTo).toBeUndefined();
    expect(scripts.some(s => s.includes('tell orch to set c_0_0'))).toBe(true);
  });

  test('opens a window with the reason when the tab would hold more than 6 workers', async () => {
    const ids = ['K1', 'K2', 'K3', 'K4', 'K5'];
    const sizes = Object.fromEntries([['ORCH4', '245|63'], ...ids.map(id => [id, '80|20'])]);
    const { scripts, manager } = fake([row('1', 1, 'ORCH4'), ...ids.map(id => row('1', 1, id))], { ...sizes, NEW: '245|63' });
    manager.settlePollMs = 0;
    const r = await manager.createWorkerPanes({ workers: 2, sessionId: 'ORCH4', workerPanes: ids });
    expect(r).toMatchObject({ layout: 'window', reason: '7 workers would exceed 6 per tab' });
    expect(scripts.some(s => s.includes('create window'))).toBe(true);
  });

  test('uses the limits it is given', async () => {
    const ids = ['L1', 'L2'];
    const { manager } = fake([row('1', 1, 'ORCH5'), ...ids.map(id => row('1', 1, id))], { ORCH5: '245|63', L1: '100|40', L2: '100|40', NEW: '245|63' }, 'N1|0|0|245x63');
    manager.settlePollMs = 0;
    const r = await manager.createWorkerPanes({ workers: 1, sessionId: 'ORCH5', workerPanes: ids, limits: { ...DEFAULT_LAYOUT_LIMITS, maxWorkersPerTab: 2 } });
    expect(r).toMatchObject({ layout: 'window', reason: '3 workers would exceed 2 per tab' });
  });

  test('closes the panes and opens a window when iTerm made them smaller than estimated', async () => {
    const scripts: string[] = [];
    const runner = async (script: string) => {
      scripts.push(script);
      if (script.includes('ROW')) return `${row('1', 1, 'ORCH9')}\n${row('1', 1, 'WK9')}\n`;
      if (script.includes('columns of targetSession')) return script.includes('"NEW"') ? 'NEW|245|63\n' : `${script.includes('"ORCH9"') ? 'ORCH9' : 'WK9'}|122|63\n`;
      if (script.includes('create window')) return 'NEW\n';
      if (script.includes('close targetSession')) return '';
      if (script.includes('tell c_0 to set c_1')) return 'W1|\nS1|0|1|122x6\n';
      return 'W2|\nN1|0|0|245x63\n';
    };
    const m = new SessionManager(runner);
    m.settlePollMs = 0;
    const r = await m.createWorkerPanes({ workers: 1, sessionId: 'ORCH9', workerPanes: ['WK9'] });
    expect(r).toMatchObject({ layout: 'window', reason: '1 more worker would be 122x6, under 60x10' });
    expect(scripts.some(s => s.includes('close targetSession') && s.includes('"S1"'))).toBe(true);
  });

  test('layout "window" forces a window even with a group in the tab', async () => {
    const { scripts, manager } = fake([row('1', 1, 'ORCH6'), row('1', 1, 'WK6')], { ORCH6: '245|63', WK6: '122|63', NEW: '245|63' }, 'N1|0|0|245x63');
    manager.settlePollMs = 0;
    const r = await manager.createWorkerPanes({ workers: 1, sessionId: 'ORCH6', layout: 'window', workerPanes: ['WK6'] });
    expect(r.layout).toBe('window');
    expect(r.reason).toBeUndefined();
    expect(scripts.some(s => s.includes('create window'))).toBe(true);
  });

  test('addTo still joins the named pane', async () => {
    const { scripts, manager } = fake([row('1', 1, 'WK7')], { WK7: '122|40' });
    const r = await manager.createWorkerPanes({ workers: 1, addTo: 'WK7' });
    expect(r).toMatchObject({ addedTo: 'WK7' });
    expect(scripts[scripts.length - 1]).toContain('WK7');
  });

  test('a pane this process opened counts as a worker next time', async () => {
    const { manager } = fake([row('1', 1, 'ORCH8'), row('1', 1, 'N1'), row('1', 1, 'N2')], { ORCH8: '122|63', N1: '122|31', N2: '122|31' });
    const first = await manager.createWorkerPanes({ workers: 2, addTo: 'N1' });
    expect(first.workers.map(w => w.sessionId)).toEqual(['N1', 'N2']);
    const again = await manager.createWorkerPanes({ workers: 1, sessionId: 'ORCH8' });
    expect(again.addedTo).toMatch(/^N[12]$/);
  });
});

describe('a new window', () => {
  test('is sized like the orchestrator\'s window when it is opened for a layout', () => {
    const script = newWindowScript(undefined, 'ORCH');
    expect(script).toContain('"ORCH"');
    expect(script).toContain('set likeBounds to bounds of likeWindow');
    expect(script).toContain('set bounds of w to likeBounds');
    expect(script.indexOf('set likeBounds')).toBeLessThan(script.indexOf('create window'));
  });

  test('keeps the profile default without a reference pane', () => {
    expect(newWindowScript()).not.toContain('bounds');
  });

  test('createWorkerPanes asks for the orchestrator\'s size', async () => {
    const scripts: string[] = [];
    const runner = async (script: string) => {
      scripts.push(script);
      if (script.includes('create window')) return 'NEW\n';
      if (script.includes('columns of targetSession')) return script.includes('"NEW"') ? 'NEW|245|63\n' : 'ORCHW|80|25\n';
      return 'W1|\nA|0|0|245x63\n';
    };
    const m = new SessionManager(runner);
    m.settlePollMs = 0;
    await m.createWorkerPanes({ workers: 1, sessionId: 'ORCHW' });
    expect(scripts.find(s => s.includes('create window'))).toContain('"ORCHW"');
  });
});
