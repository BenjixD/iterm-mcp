// @ts-nocheck
import { describe, expect, test } from '@jest/globals';
import { formatWaitResults } from '../../src/WaitFormat.js';

const base = { settled: true, waitedMs: 5 };

describe('formatWaitResults', () => {
  test('a pane with output: a JSON status line with lines: N, then the output as raw text', () => {
    const text = formatWaitResults([{ ...base, sessionId: 'A', state: 'idle', output: 'He said "hi"\nsecond line\n\nthird' }], 'wait_for_sessions');
    const [summary, header, ...rest] = text.split('\n');
    expect(summary).toBe('1 of 1 settled, 1 with news.');
    expect(JSON.parse(header)).toEqual({ sessionId: 'A', state: 'idle', lines: 4 });
    expect(rest).toEqual(['He said "hi"', 'second line', '', 'third']);
  });

  test('panes with news come first; a pane without output is just its status line', () => {
    const text = formatWaitResults([
      { ...base, sessionId: 'quiet', settled: false, state: 'working' },
      { ...base, sessionId: 'news', output: 'done' },
    ], 'watch_project', new Map([['news', 'api']]));
    const lines = text.split('\n');
    expect(JSON.parse(lines[1])).toEqual({ label: 'api', sessionId: 'news', lines: 1 });
    expect(lines[2]).toBe('done');
    expect(JSON.parse(lines[3])).toEqual({ sessionId: 'quiet', state: 'working', settled: false });
    expect(lines).toHaveLength(4);
  });

  test('an unchanged pane has no output block', () => {
    const text = formatWaitResults([{ ...base, sessionId: 'A', unchanged: true, output: 'old' }], 'wait_for_sessions');
    expect(text.split('\n')).toHaveLength(2);
    expect(JSON.parse(text.split('\n')[1])).toMatchObject({ unchanged: true });
  });
});
