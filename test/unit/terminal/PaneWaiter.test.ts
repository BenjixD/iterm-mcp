import { jest, describe, expect, test } from '@jest/globals';
import { paneRunner } from '../../helpers/paneRunner.js';
import SessionIO from '../../../src/terminal/SessionIO.js';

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

  test('an invalid session id is an error entry, not a thrown error', async () => {
    const [result] = await new SessionIO(paneRunner(() => 'x')).wait({ sessionIds: ['bad"id'], timeoutMs: 50 });
    expect(result).toMatchObject({ settled: false, error: expect.stringContaining('Invalid session id') });
  });
});

describe('SessionIO.wait output', () => {
  test('outputLines 0 returns no pane text; a positive count returns that many lines', async () => {
    const runner = jest.fn(paneRunner(() => 'line1\nline2\nSTATUS: done — ok\n'));
    const wait = (outputLines?: number) => new SessionIO(runner).wait({ sessionIds: ['A'], pollMs: 5, settleMs: 10, timeoutMs: 100, outputLines });
    const [quiet] = await wait(0);
    expect(quiet).toMatchObject({ sessionId: 'A', settled: true });
    expect(quiet.output).toBeUndefined();
    const [full] = await wait(2);
    expect(full.output).toBe('line2\nSTATUS: done — ok');
  });

  test('a pane still changing at the timeout returns its last text', async () => {
    let n = 0;
    const runner = jest.fn(paneRunner(() => `tick ${++n}`));
    const [result] = await new SessionIO(runner).wait({ sessionIds: ['A'], pollMs: 5, settleMs: 1000, timeoutMs: 40, outputLines: 5 });
    expect(result).toMatchObject({ settled: false });
    expect(result.output).toMatch(/^tick \d+$/);
  });
});

describe('SessionIO.wait with returnWhen any', () => {
  test('returns once one pane settles; the others come back interrupted with their current text', async () => {
    const runner = jest.fn(paneRunner(id => (id === 'DONE' ? 'finished' : `busy ${Math.random()}`)));
    const started = Date.now();
    const results = await new SessionIO(runner).wait({
      sessionIds: ['BUSY', 'DONE'], pollMs: 5, settleMs: 30, timeoutMs: 5000, returnWhen: 'any', outputLines: 3,
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(results[1]).toMatchObject({ sessionId: 'DONE', settled: true });
    expect(results[0]).toMatchObject({ sessionId: 'BUSY', settled: false, interrupted: true });
    expect(results[0].output).toMatch(/^busy /);
  });
});
