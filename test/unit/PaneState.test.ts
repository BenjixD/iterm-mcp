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
