import { jest, describe, expect, test, beforeEach } from '@jest/globals';
import * as fs from 'node:fs';
import { paneRunner } from '../../helpers/paneRunner.js';
import type { RunAppleScript } from '../../../src/terminal/applescript.js';
import SessionIO from '../../../src/terminal/SessionIO.js';
import { resetWaitMemory } from '../../../src/terminal/PaneWaiter.js';

beforeEach(() => {
  resetWaitMemory();
  delete process.env.ITERM_SESSION_ID;
});

const fixture = (name: string) => fs.readFileSync(new URL(`../../fixtures/${name}.txt`, import.meta.url), 'utf8');
const PERMISSION = fixture('approval-bash-permission');
const TRUST = fixture('approval-folder-trust');

describe('SessionIO.wait', () => {
  test('waits on panes concurrently and reports each as it settles', async () => {
    // A changes for 3 polls then stops; B never stops changing.
    const reads: Record<string, number> = { A: 0, B: 0 };
    const runner = jest.fn(paneRunner(id => {
      reads[id]++;
      if (id === 'A') return reads.A <= 3 ? `working ${reads.A}` : 'line1\nSTATUS: done — ok\n';
      return `spinner ${reads.B}`;
    }));

    const started = Date.now();
    const results = await new SessionIO(runner).wait({
      sessionIds: ['A', 'B'], pollMs: 10, settleMs: 40, timeoutMs: 300, outputLines: 1,
    });
    const elapsed = Date.now() - started;

    expect(results[0]).toMatchObject({ sessionId: 'A', settled: true, output: 'STATUS: done — ok' });
    expect(results[1]).toMatchObject({ sessionId: 'B', settled: false });
    // Concurrent: total time is about the timeout, not timeout + A's time.
    expect(elapsed).toBeLessThan(600);
  });

  test('reads every watched pane with one script per round, tail only', async () => {
    const runner = jest.fn(paneRunner(id => `${id} screen`));
    await new SessionIO(runner).wait({ sessionIds: ['A', 'B', 'C'], pollMs: 5, settleMs: 10, timeoutMs: 100 });
    const reads = runner.mock.calls.map(c => c[0]);
    expect(reads.every(script => script.includes('set wanted to {"A", "B", "C"}'))).toBe(true);
    expect(reads[0]).toMatch(/tailText\(paneText, \d+\)/);
  });

  test('a pane that is missing or unreadable does not fail the others', async () => {
    const runner = jest.fn(paneRunner(id => {
      if (id === 'GONE') return undefined;
      if (id === 'BAD') throw new Error('Can\'t get contents (-1728)');
      return 'all good\n';
    }));
    const results = await new SessionIO(runner).wait({ sessionIds: ['A', 'GONE', 'BAD'], pollMs: 5, settleMs: 10, timeoutMs: 200 });
    expect(results[0]).toMatchObject({ sessionId: 'A', settled: true });
    expect(results[1]).toMatchObject({ sessionId: 'GONE', settled: false, error: 'iTerm session not found: GONE' });
    expect(results[2]).toMatchObject({ sessionId: 'BAD', settled: false, error: expect.stringContaining('-1728') });
  });

  test('a pane that is gone is not retried', async () => {
    const runner = jest.fn(async () => { throw new Error('execution error: iTerm session not found: X (-2700)'); });
    await new SessionIO(runner).wait({ sessionIds: ['X'], pollMs: 5, timeoutMs: 50 });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  test('returns an error entry for a pane that disappears', async () => {
    const runner = jest.fn(async () => { throw new Error('iTerm session not found: X'); });
    const [result] = await new SessionIO(runner).wait({ sessionIds: ['X'], pollMs: 5, settleMs: 10, timeoutMs: 50 });
    expect(result).toMatchObject({ sessionId: 'X', settled: false, error: 'iTerm session not found: X' });
  });
});

describe('SessionIO.wait with outputLines 0', () => {
  test('returns state without pane text, and does not mark the text as seen', async () => {
    const runner = jest.fn(paneRunner(() => 'line1\nSTATUS: done — ok\n'));
    const wait = (outputLines?: number) => new SessionIO(runner).wait({ sessionIds: ['A'], pollMs: 5, settleMs: 10, timeoutMs: 100, outputLines });
    const [quiet] = await wait(0);
    expect(quiet).toMatchObject({ sessionId: 'A', settled: true, output: '' });
    expect(quiet.outputIsNew).toBeUndefined();
    const [full] = await wait(5);
    expect(full.output).toContain('STATUS: done');
    expect(full.unchanged).toBeUndefined();
  });

  test('still returns the pane text when the state needs a person: a permission prompt', async () => {
    const runner = jest.fn(paneRunner(() => PERMISSION));
    const [result] = await new SessionIO(runner).wait({ sessionIds: ['P'], pollMs: 5, settleMs: 10, timeoutMs: 100, outputLines: 0 });
    expect(result).toMatchObject({ needsApproval: true });
    expect(result.output).toContain('Do you want to proceed?');
  });

  test('still returns the pane text of an agent that has exited, or whose model is unavailable', async () => {
    const gone = { exited: async () => true, exitedMany: async (ids: string[]) => new Set(ids) };
    const [exited] = await new SessionIO(paneRunner(() => 'last words\n'), Date.now, gone).wait({ sessionIds: ['A'], agentPanes: ['A'], pollMs: 5, timeoutMs: 100, outputLines: 0 });
    expect(exited).toMatchObject({ state: 'exited' });
    expect(exited.output).toContain('last words');
    const waitUnavailable = (outputLines: number) => new SessionIO(paneRunner(() => fixture('opencode-model-unavailable'))).wait({ sessionIds: ['B'], pollMs: 5, settleMs: 10, timeoutMs: 100, outputLines });
    const [unavailable] = await waitUnavailable(0);
    expect(unavailable).toMatchObject({ state: 'model-unavailable' });
    expect(unavailable.output).toBe((await waitUnavailable(15))[0].output);
  });
});

describe('SessionIO.wait on a scrolled pane', () => {
  test('wait_for_sessions flags a scrolled pane', async () => {
    const runner = jest.fn(paneRunner(() => '3:19 old reply\n  Jump to bottom (click)\n'));
    const [result] = await new SessionIO(runner).wait({ sessionIds: ['A'], pollMs: 5, settleMs: 10, timeoutMs: 100 });
    expect(result).toMatchObject({ settled: true, looksScrolled: true });
  });
});

describe('SessionIO.wait with approvals', () => {
  test('returns as soon as one pane needs approval, interrupting the others', async () => {
    const runner = jest.fn(paneRunner(id => {
      if (id === 'P2') return PERMISSION;
      return `working ${Math.random()}`; // never settles
    }));
    const started = Date.now();
    const results = await new SessionIO(runner).wait({
      sessionIds: ['P1', 'P2', 'P3'], pollMs: 5, settleMs: 50, timeoutMs: 5000,
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(results[1]).toMatchObject({ sessionId: 'P2', needsApproval: true, settled: false });
    expect(results[1].approvalPrompt).toContain('Do you want to proceed?');
    expect(results[0]).toMatchObject({ sessionId: 'P1', interrupted: true, settled: false });
    expect(results[2]).toMatchObject({ sessionId: 'P3', interrupted: true });
  });

  test('with returnOnApproval false, other panes keep being watched', async () => {
    let n = 0;
    const runner = jest.fn(paneRunner(id => (id === 'P2' ? PERMISSION : (++n < 4 ? `w${n}` : 'done'))));
    const results = await new SessionIO(runner).wait({
      sessionIds: ['P1', 'P2'], pollMs: 5, settleMs: 20, timeoutMs: 2000, returnOnApproval: false,
    });
    expect(results[0]).toMatchObject({ sessionId: 'P1', settled: true });
    expect(results[1]).toMatchObject({ sessionId: 'P2', needsApproval: true });
  });

  test('waitThroughApprovals keeps watching until the prompt is answered', async () => {
    let reads = 0;
    const runner = jest.fn(paneRunner(() => {
      reads++;
      if (reads <= 5) return PERMISSION;          // user hasn't answered yet
      if (reads <= 8) return `running ${reads}`;   // answered; agent working
      return '[q1] ready\n\n> \n';                // settled
    }));
    const [result] = await new SessionIO(runner).wait({
      sessionIds: ['P2'], pollMs: 5, settleMs: 20, timeoutMs: 3000, waitThroughApprovals: true,
    });
    expect(result).toMatchObject({ settled: true, approvalAnswered: true });
    expect(result.output).toContain('[q1] ready');
  });

  test('waitThroughApprovals reports a prompt still unanswered at the timeout', async () => {
    const runner = jest.fn(paneRunner(() => TRUST));
    const [result] = await new SessionIO(runner).wait({
      sessionIds: ['P1'], pollMs: 5, settleMs: 10, timeoutMs: 60, waitThroughApprovals: true,
    });
    expect(result).toMatchObject({ settled: false, needsApproval: true });
  });
});
