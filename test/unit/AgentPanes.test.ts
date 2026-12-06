// @ts-nocheck
import { jest, describe, expect, test } from '@jest/globals';
import AgentPanes, { exitedError } from '../../src/AgentPanes.js';

const tracker = (answers: boolean[] | Error) => ({
  isShellInForeground: jest.fn(async () => {
    if (answers instanceof Error) throw answers;
    return answers.length > 1 ? answers.shift() : answers[0];
  }),
});

describe('AgentPanes.exited', () => {
  test('asks iTerm for the pane tty once, and whether a shell runs on it each time', async () => {
    const run = jest.fn(async () => '/dev/ttys004\n');
    const t = tracker([false, true]);
    const panes = new AgentPanes(run, t);
    expect(await panes.exited('A')).toBe(false);
    expect(await panes.exited('A')).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toContain('return (get tty)');
    expect(t.isShellInForeground).toHaveBeenCalledWith('/dev/ttys004');
  });

  test('false when the tty or the process list can not be read', async () => {
    expect(await new AgentPanes(async () => { throw new Error('iTerm session not found'); }, tracker([true])).exited('A')).toBe(false);
    expect(await new AgentPanes(async () => '\n', tracker([true])).exited('A')).toBe(false);
    expect(await new AgentPanes(async () => '/dev/ttys004', tracker(new Error('ps failed'))).exited('A')).toBe(false);
  });
});

test('the refusal names relaunch_agent', () => {
  expect(exitedError('p1')).toMatch(/"p1" has exited.*relaunch_agent/);
  expect(exitedError()).toMatch(/The agent in this pane has exited/);
});
