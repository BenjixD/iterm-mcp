import { describe, expect, test } from '@jest/globals';
import { formatWaitResults } from '../../../src/terminal/waitFormat.js';

const base = { settled: true, waitedMs: 5 };

describe('formatWaitResults', () => {
  test('a pane with output: a JSON status line with lines: N, then the output as raw text', () => {
    const text = formatWaitResults([{ ...base, sessionId: 'A', output: 'He said "hi"\nsecond line\n\nthird' }]);
    const [summary, header, ...rest] = text.split('\n');
    expect(summary).toBe('1 of 1 settled.');
    expect(JSON.parse(header)).toEqual({ sessionId: 'A', lines: 4 });
    expect(rest).toEqual(['He said "hi"', 'second line', '', 'third']);
  });

  test('a pane without output is just its status line; one that did not settle says so', () => {
    const text = formatWaitResults([
      { ...base, sessionId: 'quiet', settled: false },
      { ...base, sessionId: 'other', settled: false, interrupted: true },
      { ...base, sessionId: 'gone', settled: false, error: 'iTerm session not found: gone' },
    ]);
    const lines = text.split('\n');
    expect(lines[0]).toBe('0 of 3 settled, 1 still being watched when another settled.');
    expect(JSON.parse(lines[1])).toEqual({ sessionId: 'quiet', settled: false });
    expect(JSON.parse(lines[2])).toEqual({ sessionId: 'other', settled: false, interrupted: true });
    expect(JSON.parse(lines[3])).toMatchObject({ sessionId: 'gone', error: 'iTerm session not found: gone' });
    expect(lines).toHaveLength(4);
  });
});
