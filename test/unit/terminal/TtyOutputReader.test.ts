import { describe, expect, test, jest } from '@jest/globals';
import type { RunAppleScript } from '../../../src/terminal/ItermScript.js';
import TtyOutputReader from '../../../src/terminal/TtyOutputReader.js';

const FS = '\u001f';
const RS = '\u001e';
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');

describe('TtyOutputReader.callMany', () => {
  test('reads every pane with one script and trims each', async () => {
    const run = jest.fn(async () => `A${FS}ok${FS}${lines(10)}\n${RS}B${FS}ok${FS}b\n${RS}${FS}lookup${FS}${RS}\n`);
    const reads = await TtyOutputReader.callMany(['A', 'B'], run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(reads.get('A')).toEqual({ text: lines(10) });
    expect(reads.get('B')).toEqual({ text: 'b' });
  });

  test('a pane that is not found or cannot be read has an error; the others still come back', async () => {
    const run = jest.fn(async () => `A${FS}ok${FS}a${RS}B${FS}error${FS}boom (-1)${RS}${FS}lookup${FS}${RS}\n`);
    const reads = await TtyOutputReader.callMany(['A', 'B', 'C'], run);
    expect(reads.get('A')).toEqual({ text: 'a' });
    expect(reads.get('B')).toEqual({ error: 'boom (-1)' });
    expect(reads.get('C')).toEqual({ error: expect.stringContaining('not found') });
  });

  test('no panes, no script', async () => {
    const run = jest.fn<RunAppleScript>();
    expect((await TtyOutputReader.callMany([], run)).size).toBe(0);
    expect(run).not.toHaveBeenCalled();
  });
});
