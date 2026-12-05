// @ts-nocheck
import { jest, describe, expect, test, beforeEach } from '@jest/globals';
import { compactOutput, contentLines, detectUi, isBusy, lastStatus, linesAfter, readPane } from '../../src/PaneState.js';
import SessionIO, { resetWaitMemory } from '../../src/SessionIO.js';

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

describe('lastStatus', () => {
  test('ignores the brief echoed in the user message', () => {
    expect(lastStatus(contentLines(opencode(['ready beta'])))).toBeUndefined();
    expect(lastStatus(['> End with STATUS: done when finished', '⏺ working on it'])).toBeUndefined();
  });
  test('finds the agent\'s latest STATUS line', () => {
    expect(lastStatus(['STATUS: blocked — x', '⏺ later', '⏺ STATUS: needs-input — which db?']))
      .toEqual({ kind: 'needs-input', line: 'STATUS: needs-input — which db?' });
  });
});

describe('readPane', () => {
  test('states', () => {
    expect(readPane(opencode(['thinking'], true), false).state).toBe('working');
    expect(readPane(opencode(['STATUS: done — ok']), false).state).toBe('done');
    expect(readPane(claude(['⏺ Done, no status line']), false).state).toBe('idle');
    expect(readPane(claude(['⏺ STATUS: blocked — needs creds'], false), true).state).toBe('approval');
    expect(readPane('$ ls', false).state).toBeUndefined();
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

const idIn = (script) => script.match(/\) is "([^"]+)" then/)?.[1];

describe('SessionIO.wait on agent panes', () => {
  beforeEach(() => { resetWaitMemory(); delete process.env.ITERM_SESSION_ID; });

  test('an idle agent pane settles after idleMs, not settleMs, and reports its state', async () => {
    let n = 0;
    // The sidebar counter keeps changing, which would never settle by "no change".
    const runner = jest.fn(async () => opencode(['ready', 'STATUS: done — ready']).replace('$0.07', `$0.0${n++ % 10}`));
    const started = Date.now();
    const [r] = await new SessionIO(runner).wait({ sessionIds: ['A'], settleMs: 10_000, idleMs: 30, pollMs: 10, timeoutMs: 5_000 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(r).toMatchObject({ settled: true, ui: 'opencode', state: 'done', status: { kind: 'done' } });
    expect(r.output).toContain('STATUS: done — ready');
    expect(r.output).not.toMatch(/ctrl\+p|▀/);
  });

  test('returnWhen any returns on the first pane with news; working panes get a short peek', async () => {
    const long = Array.from({ length: 30 }, (_, i) => `step ${i}`);
    const runner = jest.fn(async (script) => idIn(script) === 'FAST'
      ? claude(['⏺ STATUS: needs-input — which port?'])
      : claude([...long, `tick ${Math.random()}`], true));
    const started = Date.now();
    const results = await new SessionIO(runner).wait({ sessionIds: ['FAST', 'SLOW'], returnWhen: 'any', idleMs: 20, pollMs: 10, timeoutMs: 5_000 });
    expect(Date.now() - started).toBeLessThan(1_000);
    const [fast, slow] = results;
    expect(fast).toMatchObject({ settled: true, state: 'needs-input' });
    expect(slow).toMatchObject({ settled: false, interrupted: true, state: 'working' });
    expect(slow.output.split('\n').length).toBeLessThanOrEqual(5);
  });

  test('the next wait returns only new lines, and quiet panes do not end an "any" wait', async () => {
    let screen = claude(['⏺ one', '⏺ two', '⏺ three']);
    const runner = jest.fn(async () => screen);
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
    const io = new SessionIO(async () => claude(['⏺ old reply']));
    await io.wait({ sessionIds: ['Q'], idleMs: 10, pollMs: 10 });
    let n = 0;
    const runner = jest.fn(async (script) => idIn(script) === 'Q'
      ? claude(['⏺ old reply'])
      : (++n < 10 ? claude([`working ${n}`], true) : claude(['⏺ STATUS: done — finished'])));
    const results = await new SessionIO(runner).wait({ sessionIds: ['Q', 'W'], returnWhen: 'any', idleMs: 10, pollMs: 10, timeoutMs: 5_000 });
    expect(results[1]).toMatchObject({ settled: true, state: 'done' });
    expect(results[0]).toMatchObject({ settled: true, unchanged: true });
    expect(n).toBeGreaterThanOrEqual(10);
  });

  test('right after a send, an idle screen is not taken as the reply until the agent has started', async () => {
    const io = new SessionIO(jest.fn().mockResolvedValue(''));
    await io.send([{ sessionId: 'S', text: 'hello there' }], { verify: false });
    const idle = claude(['⏺ previous answer']);
    const waiting = await new SessionIO(async () => idle).wait({ sessionIds: ['S'], idleMs: 10, pollMs: 10, timeoutMs: 300 });
    expect(waiting[0].settled).toBe(false);

    await io.send([{ sessionId: 'S', text: 'hello again' }], { verify: false });
    let n = 0;
    const replied = await new SessionIO(async () => (++n < 3 ? claude(['⏺ thinking'], true) : claude(['⏺ the reply'])))
      .wait({ sessionIds: ['S'], idleMs: 10, pollMs: 10, timeoutMs: 2_000 });
    expect(replied[0]).toMatchObject({ settled: true, state: 'idle' });
    expect(replied[0].output).toContain('the reply');
  });
});

describe('compactOutput', () => {
  test('drops agent UI chrome and the reported STATUS line', () => {
    const raw = '\n  Ran 1 shell command\n\n⏺ [q1] no\n  STATUS: needs-input — waiting\n\n✻ Brewed for 3s · done 3:35 AM\n\n──────────────────────────────── Eval guess game · p1 ─\n❯ ';
    expect(compactOutput(raw, 'STATUS: needs-input — waiting')).toBe('  Ran 1 shell command\n\n⏺ [q1] no');
  });
});

describe('wait output with few lines', () => {
  test('outputLines counts content lines, after the chrome is dropped', () => {
    const raw = '⏺ [q3] no\n  STATUS: needs-input — waiting\n\n✻ Cogitated for 3s · done 4:23 AM\n\n──────────── Eval · p2 ─\n❯\n────────────\n  ⏵⏵ accept edits on (shift+tab to cycle)';
    expect(compactOutput(raw, 'STATUS: needs-input — waiting').split('\n').slice(-6).join('\n')).toBe('⏺ [q3] no');
  });
});

import { readFileSync } from 'node:fs';
import { cropOpencode, opencodeInputBox, opencodeSidebarColumn, opencodeUnavailableModel } from '../../src/PaneState.js';

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

describe('real opencode captures', () => {
  test('model unavailable, brief left in the input box', () => {
    const screen = fixture('opencode-model-unavailable.txt');
    expect(opencodeUnavailableModel(screen)).toBe('anthropic/claude-opus-5-5');
    expect(opencodeInputBox(screen).text).toEqual(['Reply with exactly: hello there. Then STATUS: done — said hi']);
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

  test('a finished worker: no tab bar or timing chrome, state done', () => {
    const r = readPane(fixture('opencode-done-narrow.txt'), false);
    expect(r.state).toBe('done');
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
    const runner = jest.fn(async () => box([]));
    const started = Date.now();
    const [r] = await new SessionIO(runner).wait({ sessionIds: ['A'], idleMs: 10, settleMs: 20, startingMs: 200, pollMs: 10, timeoutMs: 2_000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(r).toMatchObject({ settled: true, state: 'starting' });
    expect(r.reason).toMatch(/No reply/);
  });
});

describe('returnOn status', () => {
  test('a pause between steps does not end the wait; a STATUS line does', async () => {
    let n = 0;
    let screenA = claude(['⏺ step 1']);
    const runner = jest.fn(async (script) => {
      if (idIn(script) === 'B') return claude([`⏺ thinking ${n++}`], true);
      return screenA;
    });
    const io = new SessionIO(runner);
    setTimeout(() => { screenA = claude(['⏺ step 1', '⏺ + 2 commands']); }, 60);
    setTimeout(() => { screenA = claude(['⏺ step 1', '⏺ + 2 commands', '⏺ STATUS: done — finished']); }, 250);
    const started = Date.now();
    const [a, b] = await io.wait({ sessionIds: ['A', 'B'], returnWhen: 'any', returnOn: 'status', idleMs: 10, pollMs: 10, stoppedMs: 5_000, timeoutMs: 3_000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(240);
    expect(a).toMatchObject({ settled: true, state: 'done' });
    expect(b).toMatchObject({ interrupted: true, state: 'working' });
  });

  test('an agent stopped for stoppedMs without a STATUS line counts', async () => {
    const io = new SessionIO(async () => claude(['⏺ I stopped without a status line']));
    const [a] = await io.wait({ sessionIds: ['A'], returnWhen: 'any', returnOn: 'status', idleMs: 10, pollMs: 10, stoppedMs: 150, timeoutMs: 3_000 });
    expect(a).toMatchObject({ settled: true, state: 'idle' });
    expect(a.waitedMs).toBeGreaterThanOrEqual(140);
  });
});

import { isReflowed, joinWrapped, reflowWidth } from '../../src/PaneState.js';

describe('reflowed opencode panes', () => {
  test('rows that iTerm joined are split back at the old width', () => {
    const screen = fixture('opencode-reflowed-done.txt');
    expect(reflowWidth(screen.split('\n'))).toBe(78);
    expect(isReflowed(screen)).toBe(true);
    expect(isReflowed(fixture('opencode-done-narrow.txt'))).toBe(false);
    expect(isReflowed(fixture('opencode-sidebar-busy.txt'))).toBe(false);
  });
  test('a finished worker on a reflowed pane is done, not unsent, with its whole STATUS line', () => {
    const r = readPane(fixture('opencode-reflowed-done.txt'), false);
    expect(r.state).toBe('done');
    expect(r.confidence).toBeUndefined();
    expect(r.status.line).toBe('STATUS: done — plan written to plans/SIG-117635.md and feedback appended; the Pod Security level needs an owner decision before the chart phase.');
    expect(opencodeInputBox(fixture('opencode-reflowed-done.txt')).text).toEqual([]);
  });
  test('gutter-only rows in the input box are not unsent text', () => {
    const screen = ['     hi', '', '  ┃', '  ┃      ┃', '  ┃  Build · Claude Sonnet 5.5 Anthropic', '  ╹' + '▀'.repeat(60), '  …/r  ctrl+p commands'].join('\n');
    expect(opencodeInputBox(screen).text).toEqual([]);
    expect(readPane(screen, false).state).toBe('idle');
  });
  test('unsent and starting are always low confidence', () => {
    const box = ['', '  ┃', '  ┃  the brief', '  ┃', '  ┃  Build · Claude Sonnet 5.5 Anthropic', '  ╹' + '▀'.repeat(60), '  …/r  ctrl+p commands'].join('\n');
    expect(readPane(box, false)).toMatchObject({ state: 'unsent', confidence: 'low' });
  });
});

describe('wrapped STATUS lines', () => {
  test('rows of a wrapped STATUS line are joined', () => {
    const r = readPane(fixture('opencode-wrapped-status.txt'), false);
    expect(r.status.line).toBe('STATUS: done — reordered stack is #13439 (aws staging) → #13430 (gcp staging) → #13435 (aws production), all drafts, with CI running; #13437 is dead and replaced by #13439.');
    expect(lastStatus(['⏺ STATUS: blocked — needs the', '  staging token', '', '✻ Worked for 3s']).line).toBe('STATUS: blocked — needs the staging token');
  });
  test('a URL broken mid-token is joined without a space', () => {
    expect(joinWrapped(['STATUS: done — PR https://github.com/sigmacomputing/mono-', 'node/pull/51494'])).toBe('STATUS: done — PR https://github.com/sigmacomputing/mono-node/pull/51494');
    expect(joinWrapped(['PR https://github.com/org/repo/pull', '/12 merged'])).toBe('PR https://github.com/org/repo/pull/12 merged');
    expect(joinWrapped(['see https://x.com/a', 'and then'])).toBe('see https://x.com/a and then');
  });
  test('the next paragraph or a bullet is not part of it', () => {
    expect(lastStatus(['     STATUS: done — ok', '', '     Next steps']).line).toBe('STATUS: done — ok');
    expect(lastStatus(['     STATUS: done — ok', '     - a bullet']).line).toBe('STATUS: done — ok');
  });
});

describe('approval waits are capped', () => {
  test('with waitThroughApprovals, a prompt unanswered for maxApprovalWaitMs ends the wait', async () => {
    const prompt = ['⏺ Bash(git push)', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join('\n');
    const io = new SessionIO(async () => prompt);
    const started = Date.now();
    const [r] = await io.wait({ sessionIds: ['A'], waitThroughApprovals: true, maxApprovalWaitMs: 150, pollMs: 10, timeoutMs: 5_000 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r).toMatchObject({ needsApproval: true, state: 'approval' });
    expect(r.approvalPendingMs).toBeGreaterThanOrEqual(150);
  });
});

import { withoutRetiredStatus } from '../../src/PaneState.js';

describe('withoutRetiredStatus', () => {
  test('a STATUS line from the previous task is dropped and the worker reads as idle', () => {
    const r = withoutRetiredStatus(readPane(claude(['⏺ STATUS: done — plan is final']), false), 'STATUS: done — plan is final');
    expect(r.status).toBeUndefined();
    expect(r.state).toBe('idle');
    expect(r.reason).toMatch(/previous task/);
    expect(withoutRetiredStatus(readPane(claude(['⏺ STATUS: done — new']), false), 'STATUS: done — old').state).toBe('done');
  });
});
