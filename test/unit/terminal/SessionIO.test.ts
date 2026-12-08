import { jest, describe, expect, test, beforeEach } from '@jest/globals';
import { paneRunner } from '../../helpers/paneRunner.js';
import type { RunAppleScript } from '../../../src/terminal/applescript.js';
import type AgentPanes from '../../../src/terminal/AgentPanes.js';
import SessionIO, { keyExpression } from '../../../src/terminal/SessionIO.js';
import { resetWaitMemory } from '../../../src/terminal/PaneWaiter.js';

const idIn = (script: string) => script.match(/\) is "([^"]+)" then/)![1];

beforeEach(() => {
  resetWaitMemory();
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
    ], { verify: false });
    expect(maxInFlight).toBe(3);
    expect(results.every(r => r.ok)).toBe(true);
    expect(runner.mock.calls.map(c => idIn(c[0])).sort()).toEqual(['A', 'B', 'C']);
  });

  test('collapses newlines and escapes quotes by default', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const [result] = await new SessionIO(runner).send([{ sessionId: 'A', text: 'What is "done"?\n  Reply briefly.' }], { verify: false });
    expect(runner.mock.calls[0][0]).toContain('write text "What is \\"done\\"? Reply briefly." newline NO');
    expect(result.collapsed).toBe(true);
  });

  test('keeps lines when collapseNewlines is false', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    await new SessionIO(runner).send([{ sessionId: 'A', text: 'a\nb' }], { collapseNewlines: false, verify: false });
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
    ], { verify: false });
    expect(results.map(r => r.ok)).toEqual([true, false, false, false]);
    expect(results[2].error).toContain('your own pane');
    expect(results[3].error).toContain('Invalid session id');
  });

  test('types the text, pauses, then presses Return separately', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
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
    const screenOf = (id: string) => id === 'STUCK'
      ? 'reply: yes\n\n╭────────────╮\n│ > is it 7? │\n╰────────────╯\n  ? for shortcuts\n'
      : '> is it 7?\n\n⏺ no\n\n╭──────╮\n│ >    │\n╰──────╯\n  ? for shortcuts\n';
    const runner = jest.fn(async (script: string) => {
      // The verification reads both panes with one script.
      if (script.includes('set wanted to')) {
        const ids = [...script.match(/set wanted to \{(.*?)\}/)![1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
        return ids.map(id => `${id}\u001fok\u001f${screenOf(id)}\u001e`).join('') + '\u001flookup\u001f\u001e\n';
      }
      if (script.includes('return contents')) return screenOf(idIn(script));
      return '';
    });
    const results = await new SessionIO(runner).send([
      { sessionId: 'STUCK', text: 'is it 7?' },
      { sessionId: 'OK', text: 'is it 7?' },
    ], { verifyDelayMs: 1 });
    expect(results[0].possiblyUnsent).toBe(true);
    expect(results[1].possiblyUnsent).toBeUndefined();
  });

  test('a shell pane is never flagged: the shell echoes what was typed at its prompt', async () => {
    const runner = jest.fn(async (script: string) => (script.includes('return contents') ? '$ ls\nfile\n$ echo hello there friend\n' : ''));
    const [result] = await new SessionIO(runner).send([{ sessionId: 'SH', text: 'echo hello there friend' }], { verifyDelayMs: 1 });
    expect(result).toEqual({ sessionId: 'SH', ok: true });
  });

  test('refuses a registered agent pane whose agent has exited, and types nothing', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const results = await new SessionIO(runner, Date.now, { exited: async (id: string) => id === 'DEAD', exitedMany: async () => new Set<string>() } as unknown as AgentPanes).send([
      { sessionId: 'DEAD', text: 'are you there?' },
      { sessionId: 'LIVE', text: 'are you there?' },
      { sessionId: 'SH', text: 'ls' },
    ], { verify: false, agentPanes: ['DEAD', 'LIVE'] });
    expect(results.map(r => r.ok)).toEqual([false, true, true]);
    expect(results[0].error).toMatch(/has exited.*relaunch_agent/);
    expect(runner.mock.calls.map(c => idIn(c[0])).sort()).toEqual(['LIVE', 'SH']);
  });

  test('rejects an empty batch', async () => {
    await expect(new SessionIO(jest.fn<RunAppleScript>()).send([])).rejects.toThrow('non-empty');
  });
});

describe('SessionIO.typeLine', () => {
  test('types the text, then Return, into one pane', async () => {
    const runner = jest.fn(async (_script: string) => '');
    await new SessionIO(runner).typeLine('A-1', 'cd "/tmp" && claude');
    expect(runner).toHaveBeenCalledTimes(1);
    const script = runner.mock.calls[0][0];
    expect(script).toContain('is "A-1" then');
    expect(script).toContain('write text "cd \\"/tmp\\" && claude" newline NO');
    expect(script).toContain('write text (ASCII character 13) newline NO');
  });

  test('rejects its own pane and bad ids, typing nothing', async () => {
    process.env.ITERM_SESSION_ID = 'w0t0p0:OWN';
    const runner = jest.fn(async (_script: string) => '');
    await expect(new SessionIO(runner).typeLine('OWN', 'ls')).rejects.toThrow('your own pane');
    await expect(new SessionIO(runner).typeLine('bad"id', 'ls')).rejects.toThrow('Invalid session id');
    expect(runner).not.toHaveBeenCalled();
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
