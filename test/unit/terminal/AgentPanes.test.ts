import { jest, describe, expect, test } from '@jest/globals';
import AgentPanes, { exitedError } from '../../../src/terminal/AgentPanes.js';
import type ProcessTracker from '../../../src/terminal/ProcessTracker.js';
import type { RunAppleScript } from '../../../src/terminal/applescript.js';

/** The panes only call the one or two tracker methods the doubles below provide. */
const asTracker = (double: object) => double as unknown as ProcessTracker;

const FS = '\u001f';
const RS = '\u001e';
const ttys = (map: Record<string, string>) => jest.fn(async (_script: string) => Object.entries(map).map(([id, tty]) => `${id}${FS}ok${FS}${tty}${RS}`).join('') + `${FS}lookup${FS}${RS}\n`);
const manyTracker = (exited: string[]) => ({ shellsInForeground: jest.fn(async (paths: string[]) => new Map(paths.map(p => [p, exited.includes(p)]))) });

describe('AgentPanes.exited', () => {
  test('asks iTerm for the pane tty once, and whether a shell runs on it each time', async () => {
    const run = ttys({ A: '/dev/ttys004' });
    const answers = [false, true];
    const t = { shellsInForeground: jest.fn(async (paths: string[]) => new Map(paths.map(p => [p, answers.shift() ?? true]))) };
    const panes = new AgentPanes(run, asTracker(t));
    expect(await panes.exited('A')).toBe(false);
    expect(await panes.exited('A')).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(t.shellsInForeground).toHaveBeenCalledWith(['/dev/ttys004']);
  });

  test('false when the tty or the process list can not be read', async () => {
    expect(await new AgentPanes(async () => { throw new Error('iTerm session not found'); }, asTracker(manyTracker(['/dev/ttys004']))).exited('A')).toBe(false);
    expect(await new AgentPanes(ttys({}), asTracker(manyTracker(['/dev/ttys004']))).exited('A')).toBe(false);
    const failing = { shellsInForeground: async () => { throw new Error('ps failed'); } };
    expect(await new AgentPanes(ttys({ A: '/dev/ttys004' }), asTracker(failing)).exited('A')).toBe(false);
  });
});

describe('AgentPanes.ttyOf', () => {
  test('reads the tty once and remembers it; a pane that is not found has none', async () => {
    const run = ttys({ A: '/dev/ttys004' });
    const panes = new AgentPanes(run, asTracker(manyTracker([])));
    expect(await panes.ttyOf('A')).toBe('/dev/ttys004');
    expect(await panes.ttyOf('A')).toBe('/dev/ttys004');
    expect(await panes.ttyOf('GONE')).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(2);
  });

  test('rejects when iTerm can not be asked', async () => {
    const panes = new AgentPanes(async () => { throw new Error('iTerm is not running'); }, asTracker(manyTracker([])));
    await expect(panes.ttyOf('A')).rejects.toThrow('not running');
  });
});

describe('AgentPanes.exitedMany', () => {
  test('reads the unknown ttys with one script and the process lists with one ps, and remembers the ttys', async () => {
    const run = ttys({ A: '/dev/ttys001', B: '/dev/ttys002', C: '/dev/ttys003' });
    const t = manyTracker(['/dev/ttys002']);
    const panes = new AgentPanes(run, asTracker(t));
    expect([...await panes.exitedMany(['A', 'B', 'C'])]).toEqual(['B']);
    expect([...await panes.exitedMany(['A', 'B', 'C'])]).toEqual(['B']);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toContain('set paneText to tty');
    expect(t.shellsInForeground).toHaveBeenCalledTimes(2);
  });

  test('only asks for the ttys it does not know, and a pane it cannot find is not exited', async () => {
    const run = ttys({ A: '/dev/ttys001' });
    const panes = new AgentPanes(run, asTracker(manyTracker(['/dev/ttys001'])));
    expect([...await panes.exitedMany(['A', 'GONE'])]).toEqual(['A']);
    await panes.exitedMany(['A', 'GONE']);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0]).toContain('{"GONE"}');
  });

  test('empty when iTerm or ps fails', async () => {
    expect((await new AgentPanes(async () => { throw new Error('boom'); }, asTracker(manyTracker([]))).exitedMany(['A'])).size).toBe(0);
    const failing = { shellsInForeground: async () => { throw new Error('ps'); } };
    expect((await new AgentPanes(ttys({ A: '/dev/ttys001' }), asTracker(failing)).exitedMany(['A'])).size).toBe(0);
  });
});

test('the refusal names relaunch_agent', () => {
  expect(exitedError('p1')).toMatch(/"p1" has exited.*relaunch_agent/);
  expect(exitedError()).toMatch(/The agent in this pane has exited/);
});
