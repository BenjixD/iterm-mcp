// @ts-nocheck
import { jest, describe, expect, test } from '@jest/globals';
import TtyOutputReader from '../../src/TtyOutputReader.js';
import { paneRunner } from './paneRunner.js';

describe('TtyOutputReader.many', () => {
  test('reads all panes with one script, and formats each like call does', async () => {
    const screens = { A: 'one\ntwo\nthree\nfour\n', B: 'only\n' };
    const run = jest.fn(paneRunner(id => screens[id]));
    const result = await TtyOutputReader.many(['A', 'B'], 2, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.get('A')).toEqual({ output: TtyOutputReader.format('one\ntwo\nthree\nfour', 2) });
    expect(result.get('A')).toEqual({ output: 'two\nthree\nfour' });
    expect(result.get('B')).toEqual({ output: 'only' });
  });

  test('a pane that is gone or fails has an error entry, the others still read', async () => {
    const run = paneRunner(id => { if (id === 'BAD') throw new Error('boom (-1)'); return id === 'GONE' ? undefined : 'ok'; });
    const result = await TtyOutputReader.many(['A', 'GONE', 'BAD'], 5, run);
    expect(result.get('A')).toEqual({ output: 'ok' });
    expect(result.get('GONE')).toMatchObject({ error: expect.stringContaining('iTerm session not found') });
    expect(result.get('BAD')).toEqual({ error: 'boom (-1)' });
  });
});
