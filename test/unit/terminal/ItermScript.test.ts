import { describe, expect, test, jest } from '@jest/globals';
import type { RunAppleScript } from '../../../src/terminal/ItermScript.js';
import { PaneReadBatcher, parsePaneReads, readContentsScript, readPaneTtys, readPanes, readPanesScript, textExpression } from '../../../src/terminal/ItermScript.js';

const FS = '\u001f';
const RS = '\u001e';

describe('readPanesScript', () => {
  test('walks the windows once for all the panes, reading ids per tab', () => {
    const script = readPanesScript(['A-1', 'B-2', 'A-1']);
    expect(script).toContain('set wanted to {"A-1", "B-2"}');
    expect(script.match(/set winIds to/g)).toHaveLength(1);
    expect(script).toContain('set paneIds to (get id of sessions of tab ti of w)');
    expect(script).toContain('tell session si of tab ti of w to set paneText to contents');
    // Stops as soon as every pane is found.
    expect(script).toContain('if (count of found) >= 2 then exit repeat');
    // Windows by id, so a focus change mid-script can't shift them.
    expect(script).toContain('set w to window id wid');
  });

  test('a pane that fails to read is reported, not raised', () => {
    const script = readPanesScript(['A']);
    expect(script).toMatch(/try\n\s+set paneText to ""[\s\S]*on error errMsg number errNum\n\s+set out to out & sid & fs & "error"/);
  });

  test('without a tail the text comes back whole; with one, only its last lines', () => {
    expect(readPanesScript(['A'])).not.toContain('tailText(paneText');
    expect(readPanesScript(['A'], 120)).toContain('(my tailText(paneText, 120))');
    expect(readPanesScript(['A'], 120)).toContain('on tailText(txt, n)');
    expect(readContentsScript('A')).toContain('return contents');
    expect(readContentsScript('A', 80)).toContain('return my tailText(contents, 80)');
    expect(() => readPanesScript(['A'], 0)).toThrow('tailLines');
  });

  test('rejects unsafe ids', () => {
    expect(() => readPanesScript(['bad"id'])).toThrow('Invalid session id');
  });
});

describe('parsePaneReads', () => {
  test('reads ok and error records, and keeps text with newlines intact', () => {
    const out = `A${FS}ok${FS}line 1\nline 2\n${RS}B${FS}error${FS}boom (-1728)${RS}${FS}lookup${FS}${RS}\n`;
    const reads = parsePaneReads(out, ['A', 'B']);
    expect(reads.get('A')).toEqual({ contents: 'line 1\nline 2\n' });
    expect(reads.get('B')).toEqual({ error: 'boom (-1728)' });
  });

  test('an id that was not found gets a not-found error, with the lookup errors', () => {
    const out = `A${FS}ok${FS}text${RS}${FS}lookup${FS}window 3: Invalid index (-1719); ${RS}\n`;
    const reads = parsePaneReads(out, ['A', 'GONE']);
    expect(reads.get('A')).toEqual({ contents: 'text' });
    expect(reads.get('GONE')).toEqual({ error: 'iTerm session not found: GONE [lookup errors: window 3: Invalid index (-1719);]' });
  });
});

describe('readPaneTtys', () => {
  test('one script that reads each pane tty instead of its screen', async () => {
    const run = jest.fn(async (_script: string) => `A${FS}ok${FS}/dev/ttys001${RS}${FS}lookup${FS}${RS}\n`);
    const reads = await readPaneTtys(run, ['A', 'A']);
    expect(reads.get('A')).toEqual({ contents: '/dev/ttys001' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toContain('to set paneText to tty');
    expect(readPanesScript(['A'])).toContain('to set paneText to contents');
  });
});

describe('readPanes', () => {
  test('one script for all panes, one entry per pane', async () => {
    const run = jest.fn(async () => `A${FS}ok${FS}a${RS}B${FS}ok${FS}b${RS}${FS}lookup${FS}${RS}\n`);
    const reads = await readPanes(run, ['A', 'B'], 100);
    expect(run).toHaveBeenCalledTimes(1);
    expect([...reads.keys()]).toEqual(['A', 'B']);
  });

  test('retries a transient failure of the script', async () => {
    const run = jest.fn<RunAppleScript>()
      .mockRejectedValueOnce(new Error('Invalid index (-1719)'))
      .mockResolvedValue(`A${FS}ok${FS}a${RS}${FS}lookup${FS}${RS}\n`);
    expect((await readPanes(run, ['A'])).get('A')).toEqual({ contents: 'a' });
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('PaneReadBatcher', () => {
  const reply = (...panes: Array<[string, string]>) => `${panes.map(([id, text]) => `${id}${FS}ok${FS}${text}${RS}`).join('')}${FS}lookup${FS}${RS}\n`;

  test('reads that come close together share one script', async () => {
    const run = jest.fn(async () => reply(['A', 'a'], ['B', 'b'], ['C', 'c']));
    const batcher = new PaneReadBatcher(run, 20);
    const texts = await Promise.all([batcher.read('A', 40), batcher.read('B', 40), batcher.read('C', 40)]);
    expect(texts).toEqual(['a', 'b', 'c']);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('a lone read runs the single-pane script', async () => {
    const run = jest.fn(async () => 'screen\n');
    expect(await new PaneReadBatcher(run, 5).read('A', 40)).toBe('screen\n');
    expect(run).toHaveBeenCalledWith(readContentsScript('A', 40));
  });

  test('reads with different tails, and reads far apart, are separate scripts', async () => {
    const run = jest.fn(async () => reply(['A', 'a'], ['B', 'b']));
    const batcher = new PaneReadBatcher(run, 5);
    await Promise.all([batcher.read('A', 10), batcher.read('B', 20)]);
    expect(run).toHaveBeenCalledTimes(2);
  });

  test('two reads of the same pane share one answer', async () => {
    const run = jest.fn(async () => 'screen\n');
    const batcher = new PaneReadBatcher(run, 5);
    expect(await Promise.all([batcher.read('A'), batcher.read('A')])).toEqual(['screen\n', 'screen\n']);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test('a pane that is gone rejects only its own read', async () => {
    const run = jest.fn(async () => reply(['A', 'a']));
    const batcher = new PaneReadBatcher(run, 5);
    const [a, b] = await Promise.allSettled([batcher.read('A'), batcher.read('B')]);
    expect(a).toEqual({ status: 'fulfilled', value: 'a' });
    expect(b.status).toBe('rejected');
    expect(String((b as PromiseRejectedResult).reason.message)).toContain('iTerm session not found');
  });

  test('a failing script rejects every read in the batch', async () => {
    const run = jest.fn(async () => { throw new Error('iTerm is not running'); });
    const batcher = new PaneReadBatcher(run, 5);
    const results = await Promise.allSettled([batcher.read('A'), batcher.read('B')]);
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
  });
});

describe('textExpression', () => {
  test('plain text is one quoted literal, with quotes and backslashes escaped', () => {
    expect(textExpression('echo hi')).toBe('"echo hi"');
    expect(textExpression('say "hi" \\ it\'s & more')).toBe('"say \\"hi\\" \\\\ it\'s & more"');
    expect(textExpression('echo 🚀 café 中文')).toBe('"echo 🚀 café 中文"');
  });

  test('lines are joined with return, in parentheses', () => {
    expect(textExpression('a\nb')).toBe('("a" & return & "b")');
    expect(textExpression('a\r\nb')).toBe('("a" & return & "b")');
    expect(textExpression('"x"\n\'y\'')).toBe('("\\"x\\"" & return & "\'y\'")');
  });

  test('control characters never become \\u escapes or raw characters', () => {
    expect(textExpression('a\tb')).toBe('"a\\tb"');
    expect(textExpression('a\rb')).toBe('("a" & (ASCII character 13) & "b")');
    expect(textExpression('a\x1bb')).toBe('("a" & (ASCII character 27) & "b")');
    expect(textExpression('a\x7fb')).toBe('("a" & (ASCII character 127) & "b")');
    expect(textExpression('a\x00b')).toBe('"ab"');
    expect(textExpression('a\tb\rc\x1bd\ne\x00f')).toBe('("a\\tb" & (ASCII character 13) & "c" & (ASCII character 27) & "d" & return & "ef")');
    expect(textExpression('a\tb\rc\x1bd')).not.toMatch(/\\u|[\x00-\x1F\x7F]/);
  });
});
