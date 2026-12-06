import { jest, describe, expect, test } from '@jest/globals';
import AgentPanes, { exitedError } from '../../src/AgentPanes.js';
import type ProcessTracker from '../../src/ProcessTracker.js';
import type { RunAppleScript } from '../../src/ItermScript.js';

/** The panes only call the one or two tracker methods the doubles below provide. */
const asTracker = (double: object) => double as unknown as ProcessTracker;

const tracker = (answers: boolean[] | Error) => ({
  isShellInForeground: jest.fn(async (_path: string) => {
    if (answers instanceof Error) throw answers;
    return answers.length > 1 ? answers.shift() : answers[0];
  }),
});

describe('AgentPanes.exited', () => {
  test('asks iTerm for the pane tty once, and whether a shell runs on it each time', async () => {
    const run = jest.fn(async (_script: string) => '/dev/ttys004\n');
    const t = tracker([false, true]);
    const panes = new AgentPanes(run, asTracker(t));
    expect(await panes.exited('A')).toBe(false);
    expect(await panes.exited('A')).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toContain('return (get tty)');
    expect(t.isShellInForeground).toHaveBeenCalledWith('/dev/ttys004');
  });

  test('false when the tty or the process list can not be read', async () => {
    expect(await new AgentPanes(async () => { throw new Error('iTerm session not found'); }, asTracker(tracker([true]))).exited('A')).toBe(false);
    expect(await new AgentPanes(async () => '\n', asTracker(tracker([true]))).exited('A')).toBe(false);
    expect(await new AgentPanes(async () => '/dev/ttys004', asTracker(tracker(new Error('ps failed')))).exited('A')).toBe(false);
  });
});

describe('AgentPanes.exitedMany', () => {
  const FS = '\u001f';
  const RS = '\u001e';
  const ttys = (map: Record<string, string>) => jest.fn(async (_script: string) => Object.entries(map).map(([id, tty]) => `${id}${FS}ok${FS}${tty}${RS}`).join('') + `${FS}lookup${FS}${RS}\n`);
  const manyTracker = (exited: string[]) => ({ shellsInForeground: jest.fn(async (paths: string[]) => new Map(paths.map(p => [p, exited.includes(p)]))) });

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
