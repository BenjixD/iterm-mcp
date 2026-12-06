// @ts-nocheck
import { describe, expect, test, jest } from '@jest/globals';
import { parsePaneReads, readContentsScript, readPaneTtys, readPanes, readPanesScript } from '../../src/ItermScript.js';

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
    const run = jest.fn(async () => `A${FS}ok${FS}/dev/ttys001${RS}${FS}lookup${FS}${RS}\n`);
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
    const run = jest.fn()
      .mockRejectedValueOnce(new Error('Invalid index (-1719)'))
      .mockResolvedValue(`A${FS}ok${FS}a${RS}${FS}lookup${FS}${RS}\n`);
    expect((await readPanes(run, ['A'])).get('A')).toEqual({ contents: 'a' });
    expect(run).toHaveBeenCalledTimes(2);
  });
});
