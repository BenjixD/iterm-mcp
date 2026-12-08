import { jest, describe, expect, test, beforeEach } from '@jest/globals';
import * as fs from 'node:fs';
import { compactOutput, tailLines, tidyOutput } from '../../../src/terminal/paneOutput.js';
import { contentLines, detectApprovalPrompt, detectUi, isBusy, linesAfter, looksScrolled, looksUnsent, readPane, settleKey } from '../../../src/terminal/paneState.js';
import SessionIO from '../../../src/terminal/SessionIO.js';
import { resetWaitMemory } from '../../../src/terminal/PaneWaiter.js';
import { paneRunner } from '../../helpers/paneRunner.js';
import type { RunAppleScript } from '../../../src/terminal/applescript.js';

const SIDEBAR = ' '.repeat(120);
/** An opencode screen shaped like a real capture: conversation, sidebar, padding, input box, footer. */
const opencode = (body: string[], busy = false) => [
  '  • Team setup: beta ready check  +',
  '  ┃',
  `  ┃  You are beta. Reply with "STATUS: done — ready".${SIDEBAR}Context`,
  `  ┃${SIDEBAR}${' '.repeat(50)}17,500 tokens`,
  ...body.map(l => `     ${l}`),
  '',
  '  ┃',
  '  ┃',
  '  ┃  Build · Claude Opus 5.5 Anthropic · medium',
  '  ╹' + '▀'.repeat(150),
  busy
    ? `   ⬝■■■■■■⬝ esc interrupt${' '.repeat(120)}17.5K (2%) · $0.07  ctrl+p commands`
    : `  /…/oc-exercise/b${' '.repeat(120)}17.5K (2%) · $0.07  ctrl+p commands`,
  '',
].join('\n');

const claude = (body: string[], busy = false) => [
  ...body,
  ...(busy ? ['✻ Thinking… (12s · ↑ 1.2k tokens · esc to interrupt)'] : ['✻ Worked for 30s']),
  '─'.repeat(74),
  '❯ ',
  '─'.repeat(74),
  busy ? '  esc to interrupt' : '  ⏵⏵ auto mode on (shift+tab to cycle)',
].join('\n');

describe('detectUi / isBusy', () => {
  test('opencode idle and busy', () => {
    expect(detectUi(opencode(['hi']))).toBe('opencode');
    expect(isBusy(opencode(['hi']))).toBe(false);
    expect(isBusy(opencode(['hi'], true))).toBe(true);
  });
  test('Claude idle and busy', () => {
    expect(detectUi(claude(['hi']))).toBe('claude');
    expect(isBusy(claude(['hi']))).toBe(false);
    expect(isBusy(claude(['hi'], true))).toBe(true);
  });
  test('a shell is neither', () => {
    expect(detectUi('~/repo ❯ ls\nREADME.md\n~/repo ❯ ')).toBeUndefined();
    expect(isBusy('~/repo ❯ ')).toBe(false);
  });
});

describe('contentLines', () => {
  test('drops opencode input box, footer, sidebar and padding', () => {
    const lines = contentLines(opencode(['ready beta', 'STATUS: done — ready']));
    expect(lines.join('\n')).not.toMatch(/ctrl\+p|▀|Context|tokens|Anthropic · medium/);
    expect(lines.slice(-2).map(l => l.trim())).toEqual(['ready beta', 'STATUS: done — ready']);
    expect(lines.every(l => l.length < 80)).toBe(true);
  });
  test('drops Claude input box and footer', () => {
    const lines = contentLines(claude(['⏺ All tests pass.']));
    expect(lines).toEqual(['⏺ All tests pass.', '✻ Worked for 30s']);
  });
});

describe('readPane', () => {
  test('states', () => {
    expect(readPane(opencode(['thinking'], true), false).state).toBe('working');
    expect(readPane(opencode(['all done']), false).state).toBe('idle');
    expect(readPane(claude(['⏺ Done.']), false).state).toBe('idle');
    expect(readPane(claude(['⏺ Run it?'], false), true).state).toBe('approval');
    expect(readPane('$ ls', false).state).toBeUndefined();
  });
  test('STATUS lines mean nothing to it', () => {
    const r = readPane(claude(['⏺ STATUS: done — finished']), false);
    expect(r.state).toBe('idle');
    expect(r).not.toHaveProperty('status');
  });
  test('an exited agent reads as exited, whatever its last screen showed', () => {
    const r = readPane(claude(['⏺ working on it'], true), false, true);
    expect(r).toMatchObject({ state: 'exited' });
    expect(r.reason).toMatch(/relaunch_agent/);
    expect(readPane('$ ls', false, true).state).toBe('exited');
  });
});

describe('linesAfter', () => {
  test('returns what follows the previous snapshot', () => {
    expect(linesAfter(['a', 'b', 'c'], ['a', 'b', 'c', 'd', 'e'])).toEqual(['d', 'e']);
    expect(linesAfter(['a', 'b', 'c'], ['b', 'c'])).toEqual(undefined);
    expect(linesAfter(['x', 'b', 'c'], ['a', 'b', 'c'])).toEqual(undefined);
    expect(linesAfter(['a', 'b', 'c'], ['a', 'b', 'c'])).toEqual([]);
  });
  test('tolerates a last line that changed (a spinner)', () => {
    expect(linesAfter(['a', 'b', 'c', '⠋ Running'], ['a', 'b', 'c', 'done', 'STATUS: done'])).toEqual(['done', 'STATUS: done']);
  });
  test('nothing to anchor on', () => {
    expect(linesAfter([], ['a'])).toBeUndefined();
  });
});

describe('SessionIO.wait on agent panes', () => {
  beforeEach(() => { resetWaitMemory(); delete process.env.ITERM_SESSION_ID; });

  test('an idle agent pane settles after idleMs, not settleMs, and reports its state', async () => {
    let n = 0;
    // The sidebar counter keeps changing, which would never settle by "no change".
    const runner = jest.fn(paneRunner(() => opencode(['ready']).replace('$0.07', `$0.0${n++ % 10}`)));
    const started = Date.now();
    const [r] = await new SessionIO(runner).wait({ sessionIds: ['A'], settleMs: 10_000, idleMs: 30, pollMs: 10, timeoutMs: 5_000 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(r).toMatchObject({ settled: true, ui: 'opencode', state: 'idle' });
    expect(r).not.toHaveProperty('status');
    expect(r.output).toContain('ready');
    expect(r.output).not.toMatch(/ctrl\+p|▀/);
  });

  test('returnWhen any returns on the first pane with news; working panes get a short peek', async () => {
    const long = Array.from({ length: 30 }, (_, i) => `step ${i}`);
    const runner = jest.fn(paneRunner(id => id === 'FAST'
      ? claude(['⏺ Which port?'])
      : claude([...long, `tick ${Math.random()}`], true)));
    const started = Date.now();
    const results = await new SessionIO(runner).wait({ sessionIds: ['FAST', 'SLOW'], returnWhen: 'any', idleMs: 20, pollMs: 10, timeoutMs: 5_000 });
    expect(Date.now() - started).toBeLessThan(1_000);
    const [fast, slow] = results;
    expect(fast).toMatchObject({ settled: true, state: 'idle' });
    expect(slow).toMatchObject({ settled: false, interrupted: true, state: 'working' });
    expect(slow.output!.split('\n').length).toBeLessThanOrEqual(5);
  });

  test('the next wait returns only new lines, and quiet panes do not end an "any" wait', async () => {
    let screen = claude(['⏺ one', '⏺ two', '⏺ three']);
    const runner = jest.fn(paneRunner(() => screen));
    const io = new SessionIO(runner);
    const opts = { sessionIds: ['A'], idleMs: 10, pollMs: 10, timeoutMs: 2_000 };
    const first = (await io.wait(opts))[0];
    expect(first.outputIsNew).toBeUndefined();
    expect(first.output).toContain('⏺ one');

    screen = claude(['⏺ one', '⏺ two', '⏺ three', '⏺ four']);
    const second = (await io.wait(opts))[0];
    expect(second).toMatchObject({ outputIsNew: true, settled: true });
    expect(second.output).toBe('⏺ four');

    // Nothing new: an "any" wait on only quiet panes returns promptly, marked unchanged.
    const started = Date.now();
    const third = (await io.wait({ ...opts, returnWhen: 'any' }))[0];
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(third).toMatchObject({ settled: true, unchanged: true, output: '' });
  });

  test('a quiet pane does not end an "any" wait while another is still working', async () => {
    const io = new SessionIO(paneRunner(() => claude(['⏺ old reply'])));
    await io.wait({ sessionIds: ['Q'], idleMs: 10, pollMs: 10 });
    let n = 0;
    const runner = jest.fn(paneRunner(id => id === 'Q'
      ? claude(['⏺ old reply'])
      : (++n < 10 ? claude([`working ${n}`], true) : claude(['⏺ finished']))));
    const results = await new SessionIO(runner).wait({ sessionIds: ['Q', 'W'], returnWhen: 'any', idleMs: 10, pollMs: 10, timeoutMs: 5_000 });
    expect(results[1]).toMatchObject({ settled: true, state: 'idle' });
    expect(results[0]).toMatchObject({ settled: true, unchanged: true });
    expect(n).toBeGreaterThanOrEqual(10);
  });

  test('right after a send, an idle screen is not taken as the reply until the agent has started', async () => {
    const io = new SessionIO(jest.fn<RunAppleScript>().mockResolvedValue(''));
    await io.send([{ sessionId: 'S', text: 'hello there' }], { verify: false });
    const idle = claude(['⏺ previous answer']);
    const waiting = await new SessionIO(paneRunner(() => idle)).wait({ sessionIds: ['S'], idleMs: 10, pollMs: 10, timeoutMs: 300 });
    expect(waiting[0].settled).toBe(false);

    await io.send([{ sessionId: 'S', text: 'hello again' }], { verify: false });
    let n = 0;
    const replied = await new SessionIO(paneRunner(() => (++n < 3 ? claude(['⏺ thinking'], true) : claude(['⏺ the reply']))))
      .wait({ sessionIds: ['S'], idleMs: 10, pollMs: 10, timeoutMs: 2_000 });
    expect(replied[0]).toMatchObject({ settled: true, state: 'idle' });
    expect(replied[0].output).toContain('the reply');
  });
});

describe('compactOutput', () => {
  test('drops agent UI chrome', () => {
    const raw = '\n  Ran 1 shell command\n\n⏺ [q1] no\n\n✻ Brewed for 3s · done 3:35 AM\n\n──────────────────────────────── Eval guess game · p1 ─\n❯ ';
    expect(compactOutput(raw)).toBe('  Ran 1 shell command\n\n⏺ [q1] no');
  });
});

describe('tidyOutput', () => {
  test('cuts trailing spaces and collapses blank runs on a plain shell pane, but keeps its rule lines', () => {
    expect(tidyOutput('\n\n$ ls   \na\n\n\n\n--------------------\nb  \n\n\n')).toBe('$ ls\na\n\n--------------------\nb');
  });

  test('drops agent chrome when an agent UI is on screen', () => {
    const raw = '\n  Ran 1 shell command\n\n⏺ [q1] no\n\n✻ Brewed for 3s · done 3:35 AM\n\n──────────── Eval · p1 ─\n❯ \n  ⏵⏵ accept edits on (shift+tab to cycle)';
    expect(tidyOutput(raw)).toBe('  Ran 1 shell command\n\n⏺ [q1] no');
  });
});

describe('compactOutput: opencode gutter and indentation', () => {
  test('drops the ┃ gutter, the indentation every line shares and the background hint', () => {
    const raw = '  ┃  [from orchestrator] T-1: do it\n\n     + 2 commands\n\n     Done here.\n     Press ctrl+b to move running work to the background';
    expect(compactOutput(raw)).toBe('[from orchestrator] T-1: do it\n\n  + 2 commands\n\n  Done here.');
  });

  test('keeps the layout of text that is not indented throughout', () => {
    expect(compactOutput('a\n    b')).toBe('a\n    b');
  });
});

describe('tidyOutput on opencode screens', () => {
  test('drops the input box, border and footer, keeping the conversation', () => {
    const out = tidyOutput(opencode(['Done: 3 files changed.']));
    expect(out).toContain('Done: 3 files changed.');
    expect(out).not.toMatch(/╹▀|ctrl\+p|Build ·/);
  });

  test('keeps the model line when opencode calls the model unavailable, and text typed in the box', () => {
    const screen = fixture('opencode-model-unavailable.txt');
    const out = tidyOutput(screen);
    expect(out).toMatch(/\[input box\] Reply with exactly: hello there/);
    expect(out).toMatch(/\[input box\] .*\(unavailable\)/);
    expect(out).not.toMatch(/╹▀/);
  });

  test('keepChrome leaves the screen whole', () => {
    expect(tidyOutput(opencode(['x']), { keepChrome: true })).toMatch(/╹▀/);
  });
});

describe('wait output with few lines', () => {
  test('outputLines counts content lines, after the chrome is dropped', () => {
    const raw = '⏺ [q3] no\n\n✻ Cogitated for 3s · done 4:23 AM\n\n──────────── Eval · p2 ─\n❯\n────────────\n  ⏵⏵ accept edits on (shift+tab to cycle)';
    expect(compactOutput(raw).split('\n').slice(-6).join('\n')).toBe('⏺ [q3] no');
  });
});

import { readFileSync } from 'node:fs';
import { cropOpencode, opencodeInputBox, opencodeSidebarColumn, opencodeUnavailableModel } from '../../../src/terminal/opencodeScreen.js';

const fixture = (name: string) => readFileSync(new URL(`../../fixtures/${name}`, import.meta.url), 'utf8');

describe('real opencode captures', () => {
  test('model unavailable, brief left in the input box', () => {
    const screen = fixture('opencode-model-unavailable.txt');
    expect(opencodeUnavailableModel(screen)).toBe('anthropic/claude-opus-5-5');
    expect(opencodeInputBox(screen)!.text).toEqual(['Reply with exactly: hello there. Then STATUS: done — said hi']);
    const r = readPane(screen, false);
    expect(r.state).toBe('model-unavailable');
    expect(r.reason).toMatch(/anthropic\/claude-opus-5-5 as unavailable.*brief is still sitting unsent.*relaunch_agent/);
    expect(r.content).toEqual([]);
  });

  test('the "Model unavailable" toast alone is enough', () => {
    const toast = [
      '                  ┃  Model unavailable                                    x  ┃',
      '                  ┃  anthropic/claude-opus-5-5 is not available in this      ┃',
      '                  ┃  session\'s location                                      ┃',
    ].join('\n');
    expect(opencodeUnavailableModel(toast)).toBe('anthropic/claude-opus-5-5');
  });

  test('a finished worker: no tab bar or timing chrome, state idle', () => {
    const r = readPane(fixture('opencode-done-narrow.txt'), false);
    expect(r.state).toBe('idle');
    expect(r.content.join('\n')).not.toMatch(/New session|Greeting exchange|Switched agent|tok\/s/);
    expect(r.content.map(l => l.trim()).filter(Boolean)).toEqual([
      '┃  Reply with exactly: hello there. Then STATUS: done — said hi', 'hello there', 'STATUS: done — said hi',
    ]);
  });

  test('the sidebar column is cropped even when the gap to it is narrow', () => {
    const screen = fixture('opencode-sidebar-busy.txt');
    expect(opencodeSidebarColumn(screen.split('\n'))).toBe(82);
    const cropped = cropOpencode(screen).join('\n');
    expect(cropped).not.toMatch(/Context|tokens|Connected|spent|SIG-\s*$|Number guessing/m);
    expect(cropped).toContain('Read the friction log in full');
    expect(readPane(screen, false).state).toBe('working');
  });
});

describe('unsent and starting', () => {
  const box = (input: string[], body: string[] = []) => [
    ...body,
    '',
    '  ┃',
    ...input.map(l => `  ┃  ${l}`),
    '  ┃',
    '  ┃  Build · Claude Sonnet 5.5 Anthropic',
    '  ╹' + '▀'.repeat(80),
    '  …/repo  shift+tab agents  ctrl+p commands',
  ].join('\n');

  test('an opencode brief that never submitted', () => {
    const r = readPane(box(['Do the thing.']), false);
    expect(r).toMatchObject({ state: 'unsent' });
    expect(r.reason).toMatch(/brief is sitting unsent/);
  });
  test('text left in the box after a reply', () => {
    const r = readPane(box(['half typed'], ['     Earlier answer.']), false);
    expect(r.state).toBe('unsent');
    expect(r.reason).toMatch(/typed by the user/);
  });
  test('a fresh agent with no reply yet is starting, not idle', () => {
    expect(readPane(box([]), false).state).toBe('starting');
    expect(readPane(claude(['❯ Your starting brief is in /b.md. Read it now and follow it.']), false).state).toBe('starting');
    expect(readPane(box([], ['     Hi, on it.']), false).state).toBe('idle');
  });

  test('wait holds a starting pane for startingMs, and reports the reason', async () => {
    const runner = jest.fn(paneRunner(() => box([])));
    const started = Date.now();
    const [r] = await new SessionIO(runner).wait({ sessionIds: ['A'], idleMs: 10, settleMs: 20, startingMs: 200, pollMs: 10, timeoutMs: 2_000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(r).toMatchObject({ settled: true, state: 'starting' });
    expect(r.reason).toMatch(/No reply/);
  });
});

import { isReflowed, reflowWidth } from '../../../src/terminal/opencodeScreen.js';

describe('reflowed opencode panes', () => {
  test('rows that iTerm joined are split back at the old width', () => {
    const screen = fixture('opencode-reflowed-done.txt');
    expect(reflowWidth(screen.split('\n'))).toBe(78);
    expect(isReflowed(screen)).toBe(true);
    expect(isReflowed(fixture('opencode-done-narrow.txt'))).toBe(false);
    expect(isReflowed(fixture('opencode-sidebar-busy.txt'))).toBe(false);
  });
  test('a finished worker on a reflowed pane is idle, not unsent, and the reading is low confidence', () => {
    const r = readPane(fixture('opencode-reflowed-done.txt'), false);
    expect(r).toMatchObject({ state: 'idle', confidence: 'low' });
    expect(opencodeInputBox(fixture('opencode-reflowed-done.txt'))!.text).toEqual([]);
  });
  test('gutter-only rows in the input box are not unsent text', () => {
    const screen = ['     hi', '', '  ┃', '  ┃      ┃', '  ┃  Build · Claude Sonnet 5.5 Anthropic', '  ╹' + '▀'.repeat(60), '  …/r  ctrl+p commands'].join('\n');
    expect(opencodeInputBox(screen)!.text).toEqual([]);
    expect(readPane(screen, false).state).toBe('idle');
  });
  test('unsent and starting are always low confidence', () => {
    const box = ['', '  ┃', '  ┃  the brief', '  ┃', '  ┃  Build · Claude Sonnet 5.5 Anthropic', '  ╹' + '▀'.repeat(60), '  …/r  ctrl+p commands'].join('\n');
    expect(readPane(box, false)).toMatchObject({ state: 'unsent', confidence: 'low' });
  });
});

describe('approval waits are capped', () => {
  test('with waitThroughApprovals, a prompt unanswered for maxApprovalWaitMs ends the wait', async () => {
    const prompt = ['⏺ Bash(git push)', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join('\n');
    const io = new SessionIO(paneRunner(() => prompt));
    const started = Date.now();
    const [r] = await io.wait({ sessionIds: ['A'], waitThroughApprovals: true, maxApprovalWaitMs: 150, pollMs: 10, timeoutMs: 5_000 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r).toMatchObject({ needsApproval: true, state: 'approval' });
    expect(r.approvalPendingMs).toBeGreaterThanOrEqual(150);
  });
});

describe('SessionIO.wait on a registered agent pane that has exited', () => {
  beforeEach(() => { resetWaitMemory(); delete process.env.ITERM_SESSION_ID; });
  const panes = (exited: boolean) => ({ exited: async () => exited, exitedMany: async (ids: string[]) => new Set(exited ? ids : []) });

  test('is returned at once as exited, even though the screen still shows the agent', async () => {
    const io = new SessionIO(paneRunner(() => claude(['⏺ working'], true)), Date.now, panes(true));
    const started = Date.now();
    const [r] = await io.wait({ sessionIds: ['A'], agentPanes: ['A'], pollMs: 10, timeoutMs: 5_000 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(r).toMatchObject({ settled: true, state: 'exited' });
    expect(r.reason).toMatch(/relaunch_agent/);
  });

  test('checks all the agent panes with one exitedMany call per round', async () => {
    const exitedMany = jest.fn(async (ids: string[]) => new Set(ids.filter(id => id === 'DEAD')));
    const exited = jest.fn(async () => false);
    const io = new SessionIO(paneRunner(id => claude([`⏺ ${id}`], true)), Date.now, { exited, exitedMany });
    const results = await io.wait({ sessionIds: ['LIVE', 'DEAD'], agentPanes: ['LIVE', 'DEAD'], returnWhen: 'any', pollMs: 10, timeoutMs: 5_000 });
    expect(results[1]).toMatchObject({ settled: true, state: 'exited' });
    expect(exitedMany).toHaveBeenCalledWith(['LIVE', 'DEAD']);
    expect(exited).not.toHaveBeenCalled();
  });

  test('ends an "any" wait', async () => {
    const io = new SessionIO(paneRunner(id => claude([`⏺ ${id}`], true)), Date.now, { exited: async (id: string) => id === 'DEAD', exitedMany: async (ids: string[]) => new Set(ids.filter(id => id === 'DEAD')) });
    const results = await io.wait({ sessionIds: ['LIVE', 'DEAD'], agentPanes: ['LIVE', 'DEAD'], returnWhen: 'any', pollMs: 10, timeoutMs: 5_000 });
    expect(results[1]).toMatchObject({ settled: true, state: 'exited' });
    expect(results[0]).toMatchObject({ interrupted: true, state: 'working' });
  });

  test('panes that are not registered agents are never checked', async () => {
    const exitedMany = jest.fn(async (ids: string[]) => new Set(ids));
    const io = new SessionIO(paneRunner(() => '$ ls\nfile'), Date.now, { exited: async () => true, exitedMany });
    const [r] = await io.wait({ sessionIds: ['SH'], settleMs: 20, pollMs: 10, timeoutMs: 2_000 });
    expect(exitedMany).toHaveBeenCalledWith([]);
    expect(r.state).toBeUndefined();
  });
});

const PERMISSION = fs.readFileSync(new URL('../../fixtures/approval-bash-permission.txt', import.meta.url), 'utf8');
const TRUST = fs.readFileSync(new URL('../../fixtures/approval-folder-trust.txt', import.meta.url), 'utf8');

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
});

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
