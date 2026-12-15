import { jest, describe, expect, test, beforeEach } from '@jest/globals';
import type { RunAppleScript } from '../../../src/terminal/applescript.js';
import SessionIO, { keyExpression } from '../../../src/terminal/SessionIO.js';

const idIn = (script: string) => script.match(/\) is "([^"]+)" then/)![1];

beforeEach(() => {
  delete process.env.ITERM_SESSION_ID;
});

describe('SessionIO.send', () => {
  test('sends to every pane concurrently, not one after another', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const runner = jest.fn(async (_script: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(r => setTimeout(r, 30));
      inFlight--;
      return '';
    });
    const results = await new SessionIO(runner).send([
      { sessionId: 'A', text: 'one' },
      { sessionId: 'B', text: 'two' },
      { sessionId: 'C', text: 'three' },
    ]);
    expect(maxInFlight).toBe(3);
    expect(results.every(r => r.ok)).toBe(true);
    expect(runner.mock.calls.map(c => idIn(c[0])).sort()).toEqual(['A', 'B', 'C']);
  });

  test('collapses newlines and escapes quotes by default', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const [result] = await new SessionIO(runner).send([{ sessionId: 'A', text: 'What is "done"?\n  Reply briefly.' }]);
    expect(runner.mock.calls[0][0]).toContain('write text "What is \\"done\\"? Reply briefly." newline NO');
    expect(result.collapsed).toBe(true);
  });

  test('keeps lines when collapseNewlines is false', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    await new SessionIO(runner).send([{ sessionId: 'A', text: 'a\nb' }], { collapseNewlines: false });
    expect(runner.mock.calls[0][0]).toContain('write text ("a" & return & "b") newline NO');
  });

  test('reports per-pane failures without failing the others', async () => {
    process.env.ITERM_SESSION_ID = 'w0t0p0:OWN';
    const runner = jest.fn(async (script: string) => {
      if (idIn(script) === 'GONE') throw new Error('iTerm session not found: GONE');
      return '';
    });
    const results = await new SessionIO(runner).send([
      { sessionId: 'A', text: 'hi' },
      { sessionId: 'GONE', text: 'hi' },
      { sessionId: 'OWN', text: 'hi' },
      { sessionId: 'bad"id', text: 'hi' },
    ]);
    expect(results.map(r => r.ok)).toEqual([true, false, false, false]);
    expect(results[2].error).toContain('your own pane');
    expect(results[3].error).toContain('Invalid session id');
  });

  test('types the text, pauses, then presses Return separately', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    await new SessionIO(runner).send([{ sessionId: 'A', text: 'is it 7?' }]);
    const script = runner.mock.calls[0][0];
    const typed = script.indexOf('write text "is it 7?" newline NO');
    const pause = script.indexOf('delay 0.30');
    const enter = script.indexOf('write text (ASCII character 13) newline NO');
    expect(typed).toBeGreaterThan(-1);
    expect(pause).toBeGreaterThan(typed);
    expect(enter).toBeGreaterThan(pause);
  });

  test('rejects an empty batch', async () => {
    await expect(new SessionIO(jest.fn<RunAppleScript>()).send([])).rejects.toThrow('non-empty');
  });
});

describe('SessionIO.sendKeys', () => {
  test('maps named keys and printable characters, without Return', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    await new SessionIO(runner).sendKeys('A', ['End', 'down', 'y', 'Enter']);
    const script = runner.mock.calls[0][0];
    expect(script).toContain('write text ((ASCII character 27) & "[F") newline NO');
    expect(script).toContain('write text ((ASCII character 27) & "[B") newline NO');
    expect(script).toContain('write text "y" newline NO');
    expect(script).toContain('write text (ASCII character 13) newline NO');
  });

  test('rejects unknown keys and its own pane', async () => {
    expect(() => keyExpression('F13')).toThrow('Unknown key "F13"');
    process.env.ITERM_SESSION_ID = 'w0t0p0:OWN';
    await expect(new SessionIO(jest.fn<RunAppleScript>()).sendKeys('OWN', ['Enter'])).rejects.toThrow('your own pane');
  });
});
