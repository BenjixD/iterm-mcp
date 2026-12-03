// @ts-nocheck
import { jest, describe, expect, test, beforeEach } from '@jest/globals';
import SessionIO, { keyExpression, looksUnsent, looksScrolled } from '../../src/SessionIO.js';

const idIn = (script) => script.match(/\) is "([^"]+)" then/)[1];

beforeEach(() => {
  delete process.env.ITERM_SESSION_ID;
});

describe('SessionIO.send', () => {
  test('sends to every pane concurrently, not one after another', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const runner = jest.fn(async () => {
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
    ], { verify: false });
    expect(maxInFlight).toBe(3);
    expect(results.every(r => r.ok)).toBe(true);
    expect(runner.mock.calls.map(c => idIn(c[0])).sort()).toEqual(['A', 'B', 'C']);
  });

  test('collapses newlines and escapes quotes by default', async () => {
    const runner = jest.fn().mockResolvedValue('');
    const [result] = await new SessionIO(runner).send([{ sessionId: 'A', text: 'What is "done"?\n  Reply briefly.' }], { verify: false });
    expect(runner.mock.calls[0][0]).toContain('write text "What is \\"done\\"? Reply briefly." newline NO');
    expect(result.collapsed).toBe(true);
  });

  test('keeps lines when collapseNewlines is false', async () => {
    const runner = jest.fn().mockResolvedValue('');
    await new SessionIO(runner).send([{ sessionId: 'A', text: 'a\nb' }], { collapseNewlines: false, verify: false });
    expect(runner.mock.calls[0][0]).toContain('write text ("a" & return & "b") newline NO');
  });

  test('reports per-pane failures without failing the others', async () => {
    process.env.ITERM_SESSION_ID = 'w0t0p0:OWN';
    const runner = jest.fn(async (script) => {
      if (idIn(script) === 'GONE') throw new Error('iTerm session not found: GONE');
      return '';
    });
    const results = await new SessionIO(runner).send([
      { sessionId: 'A', text: 'hi' },
      { sessionId: 'GONE', text: 'hi' },
      { sessionId: 'OWN', text: 'hi' },
      { sessionId: 'bad"id', text: 'hi' },
    ], { verify: false });
    expect(results.map(r => r.ok)).toEqual([true, false, false, false]);
    expect(results[2].error).toContain('your own pane');
    expect(results[3].error).toContain('Invalid session id');
  });

  test('types the text, pauses, then presses Return separately', async () => {
    const runner = jest.fn().mockResolvedValue('');
    await new SessionIO(runner).send([{ sessionId: 'A', text: 'is it 7?' }], { verify: false });
    const script = runner.mock.calls[0][0];
    const typed = script.indexOf('write text "is it 7?" newline NO');
    const pause = script.indexOf('delay 0.30');
    const enter = script.indexOf('write text (ASCII character 13) newline NO');
    expect(typed).toBeGreaterThan(-1);
    expect(pause).toBeGreaterThan(typed);
    expect(enter).toBeGreaterThan(pause);
  });

  test('flags a message that still shows in the input box', async () => {
    const runner = jest.fn(async (script) => {
      if (script.includes('return contents')) {
        return idIn(script) === 'STUCK'
          ? 'reply: yes\n\n╭────────────╮\n│ > is it 7? │\n╰────────────╯\n  ? for shortcuts\n'
          : '> is it 7?\n\n⏺ no\n\n╭──────╮\n│ >    │\n╰──────╯\n  ? for shortcuts\n';
      }
      return '';
    });
    const results = await new SessionIO(runner).send([
      { sessionId: 'STUCK', text: 'is it 7?' },
      { sessionId: 'OK', text: 'is it 7?' },
    ], { verifyDelayMs: 1 });
    expect(results[0].possiblyUnsent).toBe(true);
    expect(results[1].possiblyUnsent).toBeUndefined();
  });

  test('rejects an empty batch', async () => {
    await expect(new SessionIO(jest.fn()).send([])).rejects.toThrow('non-empty');
  });
});

describe('SessionIO.wait', () => {
  test('waits on panes concurrently and reports each as it settles', async () => {
    // A changes for 3 polls then stops; B never stops changing.
    const reads = { A: 0, B: 0 };
    const runner = jest.fn(async (script) => {
      const id = idIn(script);
      reads[id]++;
      if (id === 'A') return reads.A <= 3 ? `working ${reads.A}` : 'line1\nSTATUS: done — ok\n';
      return `spinner ${reads.B}`;
    });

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

  test('returns an error entry for a pane that disappears', async () => {
    const runner = jest.fn(async () => { throw new Error('iTerm session not found: X'); });
    const [result] = await new SessionIO(runner).wait({ sessionIds: ['X'], pollMs: 5, settleMs: 10, timeoutMs: 50 });
    expect(result).toMatchObject({ sessionId: 'X', settled: false, error: 'iTerm session not found: X' });
  });
});

describe('SessionIO.sendKeys', () => {
  test('maps named keys and printable characters, without Return', async () => {
    const runner = jest.fn().mockResolvedValue('');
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
    await expect(new SessionIO(jest.fn()).sendKeys('OWN', ['Enter'])).rejects.toThrow('your own pane');
  });
});

describe('looksUnsent', () => {
  test('ignores very short messages and text higher up the screen', () => {
    expect(looksUnsent('y', '> y')).toBe(false);
    // Submitted: the echo is above an empty input box.
    expect(looksUnsent('is it 7?', '> is it 7?\n\n⏺ yes\n\n────────\n> \n────────\n  ? for shortcuts\n')).toBe(false);
    // Unsent, newer style with rules instead of a box.
    expect(looksUnsent('is it 7?', '⏺ yes\n\n────────\n> is it 7?\n────────\n  ? for shortcuts\n')).toBe(true);
  });

  test('matches a message wrapped across lines of the input box', () => {
    const screen = '╭──────────────────────────╮\n│ > please summarise the a │\n│ uth module now           │\n╰──────────────────────────╯\n';
    expect(looksUnsent('please summarise the auth module now', screen)).toBe(true);
  });
});

describe('looksScrolled', () => {
  test('spots the Jump to bottom hint near the bottom only', () => {
    expect(looksScrolled('old output\n  Jump to bottom (click)\n')).toBe(true);
    expect(looksScrolled('Jump to bottom\n' + 'line\n'.repeat(20))).toBe(false);
    expect(looksScrolled('> \n  ? for shortcuts\n')).toBe(false);
  });

  test('wait_for_sessions flags a scrolled pane', async () => {
    const runner = jest.fn().mockResolvedValue('3:19 old reply\n  Jump to bottom (click)\n');
    const [result] = await new SessionIO(runner).wait({ sessionIds: ['A'], pollMs: 5, settleMs: 10, timeoutMs: 100 });
    expect(result).toMatchObject({ settled: true, looksScrolled: true });
  });
});
