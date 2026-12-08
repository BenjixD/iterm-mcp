import { jest, describe, expect, test, beforeEach } from '@jest/globals';
import * as fs from 'node:fs';
import { paneRunner } from '../../helpers/paneRunner.js';
import type { RunAppleScript } from '../../../src/terminal/applescript.js';
import type AgentPanes from '../../../src/terminal/AgentPanes.js';
import SessionIO, { keyExpression, looksUnsent, looksScrolled, detectApprovalPrompt, settleKey, tailLines, resetWaitMemory } from '../../../src/terminal/SessionIO.js';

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
    const runner = jest.fn(paneRunner(() => '3:19 old reply\n  Jump to bottom (click)\n'));
    const [result] = await new SessionIO(runner).wait({ sessionIds: ['A'], pollMs: 5, settleMs: 10, timeoutMs: 100 });
    expect(result).toMatchObject({ settled: true, looksScrolled: true });
  });
});

const PERMISSION = [
  '⏺ Bash(jot -r 1 1 10 > ~/iterm-game/secret-p2.txt)',
  '',
  '╭──────────────────────────────────────────╮',
  '│ Bash command                             │',
  '│   jot -r 1 1 10 > ~/iterm-game/secret-p2 │',
  '│ Do you want to proceed?                  │',
  '│ ❯ 1. Yes                                 │',
  '│   2. Yes, and don\'t ask again for jot    │',
  '│   3. No, and tell Claude what to do differently (esc) │',
  '╰──────────────────────────────────────────╯',
].join('\n');
const TRUST = 'Do you trust the files in this folder?\n\n/Users/me/iterm-game\n\n❯ 1. Yes, proceed\n  2. No, exit\n';

describe('settleKey', () => {
  test('ignores spinners in opencode\'s session tab bar only', () => {
    const tabs = (s: string) => ` ${s} Orchestrator session • Worker   +\n  ┃  ready\n`;
    expect(settleKey(tabs('⠋'))).toBe(settleKey(tabs('⠸')));
    const body = (s: string) => ` Worker   +\n  ┃  ${s} npm test\n`;
    expect(settleKey(body('⠋'))).not.toBe(settleKey(body('⠸')));
  });
});

describe('tailLines', () => {
  test('collapses opencode padding so the budget goes to content', () => {
    const screen = ['  ┃  [q1] hi', '     [q1] 42', ...Array(30).fill('   '), '  ┃  ', '  ┃  ', '  ┃  Build · model', '  ctrl+p commands   '].join('\n');
    expect(tailLines(screen, 5)).toBe(['  ┃  [q1] hi', '     [q1] 42', '', '  ┃  Build · model', '  ctrl+p commands'].join('\n'));
  });
  test('keeps single blank lines and drops trailing ones', () => {
    expect(tailLines('a\n\nb\n\n\n', 10)).toBe('a\n\nb');
  });
});

describe('detectApprovalPrompt', () => {
  test('recognises permission and trust prompts and returns their lines', () => {
    const prompt = detectApprovalPrompt(PERMISSION);
    expect(prompt).toContain('Do you want to proceed?');
    expect(prompt).toContain('1. Yes');
    expect(detectApprovalPrompt(TRUST)).toContain('Do you trust the files in this folder?');
  });

  test('recognises the real Claude Code 2.1.337 trust question and read permission', () => {
    const fx = (name: string) => fs.readFileSync(new URL(`../../fixtures/${name}.txt`, import.meta.url), 'utf8');
    expect(detectApprovalPrompt(fx('claude-2.1.337-trust-prompt'))).toContain('Is this a project you created or one you trust?');
    expect(detectApprovalPrompt(fx('claude-2.1.337-permission-read'))).toContain('Do you want to proceed?');
    expect(detectApprovalPrompt(fx('claude-2.1.337-ready-accept-edits'))).toBeNull();
  });

  test('recognises Claude Code\'s add-directory prompt', () => {
    const ADD_DIR = [
      ' Adding a new directory:',
      '',
      ' /Users/me/.iterm-mcp/projects/exc',
      '',
      " This session hasn't worked here before. Is this a directory you created or one you trust?",
      '',
      ' ❯ No, start without it',
      '   Yes, add it',
      '',
      ' Enter to confirm · Esc to exit',
    ].join('\n');
    expect(detectApprovalPrompt(ADD_DIR)).toContain('Adding a new directory');
  });

  test('recognises the add-directory prompt when a narrow pane wraps its sentence', () => {
    const WRAPPED = [
      ' Adding a new directory:',
      ' /Users/me/.iterm-mcp/projects/exc',
      " This session hasn't worked here before. Is this a directory you created or one",
      ' you trust?',
      ' ❯ No, start without it',
      '   Yes, add it',
    ].join('\n');
    expect(detectApprovalPrompt(WRAPPED)).toContain('Yes, add it');
  });

  test('recognises an opencode permission prompt', () => {
    // As captured from an opencode pane, side panel trimmed.
    const OPENCODE = [
      '  ┃  ⠧ ls ~/outside',
      '     Press ctrl+b to move running work to the background',
      '  ┃',
      '  ┃  △ Permission required',
      '  ┃',
      '  ┃  $ ls ~/outside',
      '  ┃',
      '  ┃   Allow once   Always allow   Reject              ctrl+f fullscreen  ⇆ select  enter confirm',
      '  ┃                                                    /…/repo',
    ].join('\n');
    const prompt = detectApprovalPrompt(OPENCODE);
    expect(prompt).toContain('Permission required');
    expect(prompt).toContain('$ ls ~/outside');
    expect(prompt).toContain('Allow once');
    expect(detectApprovalPrompt('  ┃  Build · Claude Opus · medium\n  ctrl+p commands\n')).toBeNull();
  });

  test('ignores ordinary output, and prompts that scrolled far up', () => {
    expect(detectApprovalPrompt('[q2] yes\n\n> \n  ? for shortcuts\n')).toBeNull();
    expect(detectApprovalPrompt(PERMISSION + '\n' + 'done\n'.repeat(40))).toBeNull();
  });
});

describe('SessionIO.wait with approvals', () => {
  test('returns as soon as one pane needs approval, interrupting the others', async () => {
    const runner = jest.fn(paneRunner(id => {
      if (id === 'P2') return PERMISSION;
      return `working ${Math.random()}`; // never settles
    }));
    const started = Date.now();
    const results = await new SessionIO(runner).wait({
      sessionIds: ['P1', 'P2', 'P3'], pollMs: 5, settleMs: 50, timeoutMs: 5000,
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(results[1]).toMatchObject({ sessionId: 'P2', needsApproval: true, settled: false });
    expect(results[1].approvalPrompt).toContain('Do you want to proceed?');
    expect(results[0]).toMatchObject({ sessionId: 'P1', interrupted: true, settled: false });
    expect(results[2]).toMatchObject({ sessionId: 'P3', interrupted: true });
  });

  test('with returnOnApproval false, other panes keep being watched', async () => {
    let n = 0;
    const runner = jest.fn(paneRunner(id => (id === 'P2' ? PERMISSION : (++n < 4 ? `w${n}` : 'done'))));
    const results = await new SessionIO(runner).wait({
      sessionIds: ['P1', 'P2'], pollMs: 5, settleMs: 20, timeoutMs: 2000, returnOnApproval: false,
    });
    expect(results[0]).toMatchObject({ sessionId: 'P1', settled: true });
    expect(results[1]).toMatchObject({ sessionId: 'P2', needsApproval: true });
  });

  test('waitThroughApprovals keeps watching until the prompt is answered', async () => {
    let reads = 0;
    const runner = jest.fn(paneRunner(() => {
      reads++;
      if (reads <= 5) return PERMISSION;          // user hasn't answered yet
      if (reads <= 8) return `running ${reads}`;   // answered; agent working
      return '[q1] ready\n\n> \n';                // settled
    }));
    const [result] = await new SessionIO(runner).wait({
      sessionIds: ['P2'], pollMs: 5, settleMs: 20, timeoutMs: 3000, waitThroughApprovals: true,
    });
    expect(result).toMatchObject({ settled: true, approvalAnswered: true });
    expect(result.output).toContain('[q1] ready');
  });

  test('waitThroughApprovals reports a prompt still unanswered at the timeout', async () => {
    const runner = jest.fn(paneRunner(() => TRUST));
    const [result] = await new SessionIO(runner).wait({
      sessionIds: ['P1'], pollMs: 5, settleMs: 10, timeoutMs: 60, waitThroughApprovals: true,
    });
    expect(result).toMatchObject({ settled: false, needsApproval: true });
  });
});
