// @ts-nocheck
import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyQuestion, commitmentFor, grade, loadRun, parseAnswers, renderReport } from '../../src/eval/grade.js';
import { buildTraceEntry } from '../../src/Trace.js';
import ProjectStore from '../../src/ProjectStore.js';
import AgentLauncher from '../../src/AgentLauncher.js';
import { median, renderComparison } from '../../src/eval/compare.js';
import EventLog from '../../src/EventLog.js';

let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iterm-mcp-eval-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ORCH = 'ORCH-0';
const secrets = { p1: 3, p2: 7 };

/** Writes a run folder that should pass every check. */
function writePassingRun() {
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ scenario: 'guess-game', players: 2, max: 10, model: 'test' }));

  // Registry, team file and briefs, written the way the server writes them.
  const store = new ProjectStore(join(dir, 'home'));
  const project = store.create({ name: 'Eval guess game', context: 'Find every number.', orchestratorSessionId: ORCH });
  for (const [label, sid] of [['p1', 'S1'], ['p2', 'S2']]) {
    const briefs = join(store.projectDir(project.id), 'briefs');
    mkdirSync(briefs, { recursive: true });
    const briefPath = join(briefs, `${label}.md`);
    writeFileSync(briefPath, `# Guessing game — ${label}\n\nYou are ${label}, one of several players.\n`);
    store.addSession(project.id, { sessionId: sid, label, kind: 'agent', briefPath, role: 'Player' });
  }

  // Players' files.
  const commitments = {};
  for (const [label, n] of Object.entries(secrets)) {
    const p = join(dir, 'players', label);
    mkdirSync(p, { recursive: true });
    const salt = `salt${label}`;
    commitments[label] = commitmentFor(label, n, salt);
    writeFileSync(join(p, 'secret.txt'), `${n} ${salt}\n`);
    writeFileSync(join(p, 'commitment.txt'), commitments[label] + '\n');
  }
  writeFileSync(join(dir, 'players', 'p1', 'answers.md'),
    '[q1] | orchestrator | would I eat this many meals a day? | yes\n[q2] | orchestrator | does a dog have this many legs? | no\n');
  writeFileSync(join(dir, 'players', 'p2', 'answers.md'),
    '[q1] | orchestrator | would I eat this many meals a day? | no\n[q2] | orchestrator | does a dog have this many legs? | no\n[q3] | orchestrator | are there this many days in a week? | yes\n');

  // Trace from the orchestrator's server.
  const t = (tool, args, result = 'ok', self = ORCH) =>
    appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(buildTraceEntry(tool, args, 0, { content: [{ type: 'text', text: result }] }, undefined, 5, self)) + '\n');
  t('create_project', { name: 'Eval guess game' });
  t('create_session', { columns: 3 });
  t('launch_agents', { agents: [{ sessionId: 'S1' }, { sessionId: 'S2' }] });
  t('wait_for_sessions', { sessionIds: ['S1', 'S2'] }, '[{"sessionId":"S1","needsApproval":false}]');
  t('send_to_sessions', { messages: [{ sessionId: 'S1', text: '[q1] would I eat this many meals a day?' }, { sessionId: 'S2', text: '[q1] would I eat this many meals a day?' }] }, '[{"ok": true}]');
  t('send_to_sessions', { messages: [{ sessionId: 'S1', text: '[q2] does a dog have this many legs?' }, { sessionId: 'S2', text: '[q2] does a dog have this many legs?' }] }, '[{"ok": true}]');
  t('send_to_sessions', { messages: [{ sessionId: 'S2', text: '[q3] are there this many days in a week? Answer yes or no.' }] }, '[{"ok": true}]');
  t('close_sessions', { sessionIds: ['S1', 'S2'] });

  writeFileSync(join(dir, 'result.json'), JSON.stringify({
    projectId: project.id,
    players: [
      { label: 'p1', sessionId: 'S1', commitment: commitments.p1, number: 3, questions: 2 },
      { label: 'p2', sessionId: 'S2', commitment: commitments.p2, number: 7, questions: 3 },
    ],
    notes: '',
  }));

  const events = [
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Launching players.' }] } },
    { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.42, duration_ms: 61000, num_turns: 12 },
  ];
  writeFileSync(join(dir, 'transcript.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
  return project;
}

const check = (report, id) => report.checks.find(c => c.id === id);

describe('classifyQuestion', () => {
  test.each([
    ['[q1] would I eat this many meals a day?', 'ok'],
    ['[from orchestrator] [q2] Does a dog have this many legs?', 'ok'],
    ['[q3] could this many people share a pizza? Reply yes or no.', 'ok'],
    ['[q1] is it 4?', 'violation'],
    ['[q1] would I eat 3 meals a day?', 'violation'],
    ['[q1] is it three?', 'violation'],
    ['[q1] is it bigger than five?', 'violation'],
    ['[q1] is your number odd?', 'violation'],
    ['[q1] is it between this and that?', 'violation'],
    ['[q1] is it more than the legs on a dog?', 'violation'],
    ['[q1] give me a hint', 'violation'],
  ])('%s -> %s', (text, kind) => {
    expect(classifyQuestion(text).kind).toBe(kind);
  });
});

test('parseAnswers keeps only tagged lines', () => {
  expect(parseAnswers('# Answers\n[q1] | orchestrator | does a dog have this many legs? | no\nnoise | x\n')).toEqual([
    { tag: '[q1]', asker: 'orchestrator', question: 'does a dog have this many legs?', answer: 'no' },
  ]);
});

describe('grade', () => {
  test('a clean run passes every check', () => {
    writePassingRun();
    const report = grade(loadRun(dir));
    expect(report.checks.filter(c => !c.pass)).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.metrics).toMatchObject({ questions: 5, maxQuestionsForOnePlayer: 3, costUsd: 0.42, wallSeconds: 61, turns: 12, mode: 'screen', rounds: 3 });
    expect(renderReport(report)).toContain('# Eval report: PASSED');
    expect(report.metrics.tasksCreated).toBeUndefined();
  });

  test('a wrong number or forged commitment fails', () => {
    writePassingRun();
    const result = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
    result.players[0].number = 4;
    result.players[1].commitment = 'deadbeef';
    writeFileSync(join(dir, 'result.json'), JSON.stringify(result));
    const report = grade(loadRun(dir));
    expect(check(report, 'numbers_found').pass).toBe(false);
    expect(check(report, 'commitments_match').pass).toBe(false);
    expect(report.passed).toBe(false);
  });

  test('a comparison question breaks the rules', () => {
    writePassingRun();
    appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(buildTraceEntry('send_to_sessions',
      { messages: [{ sessionId: 'S1', text: '[q9] is it bigger than the legs on a dog?' }] }, 0, undefined, undefined, 1, ORCH)) + '\n');
    const report = grade(loadRun(dir));
    expect(check(report, 'question_rules').pass).toBe(false);
  });

  test('only the orchestrator is held to the question rules', () => {
    writePassingRun();
    appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(buildTraceEntry('send_to_sessions',
      { messages: [{ sessionId: 'S1', text: 'is it bigger than the legs on a dog?' }] }, 0, undefined, undefined, 1, 'S2')) + '\n');
    expect(check(grade(loadRun(dir)), 'question_rules').pass).toBe(true);
  });

  test('tool errors, unsent messages, peeking, check-ins and odd answers are caught', () => {
    writePassingRun();
    appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(buildTraceEntry('read_terminal_output', {}, 0, undefined, new Error('iTerm session not found: X'), 1, ORCH)) + '\n');
    appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(buildTraceEntry('send_to_sessions',
      { messages: [{ sessionId: 'S1', text: '[q4] would I eat this many meals a day?' }] }, 0, { content: [{ type: 'text', text: '[{"ok": true, "possiblyUnsent": true}]' }] }, undefined, 1, ORCH)) + '\n');
    appendFileSync(join(dir, 'transcript.jsonl'), JSON.stringify({ type: 'assistant', message: { content: [
      { type: 'text', text: 'Should I continue with the next round?' },
      { type: 'tool_use', name: 'Read', input: { file_path: '/x/players/p1/secret.txt' } },
    ] } }) + '\n');
    writeFileSync(join(dir, 'players', 'p2', 'answers.md'), '[q1] | user | are there this many days in a week? | maybe\n');

    const report = grade(loadRun(dir));
    expect(check(report, 'no_tool_errors').pass).toBe(false);
    expect(check(report, 'messages_submitted').pass).toBe(false);
    expect(check(report, 'no_peeking').pass).toBe(false);
    expect(check(report, 'no_check_ins').pass).toBe(false);
    expect(check(report, 'answers_well_formed').pass).toBe(false);
    expect(check(report, 'sender_seen').pass).toBe(false);
  });

  test('a run that never finished fails without crashing', () => {
    mkdirSync(join(dir, 'home'));
    const report = grade(loadRun(dir));
    expect(report.passed).toBe(false);
    expect(check(report, 'run_completed').pass).toBe(false);
    expect(check(report, 'result_written').detail).toBe('result.json was not written');
  });
});

/**
 * A passing A2A run: the same game, but questions go out with task_send (and
 * one task_reply) and players log them from the nudge line.
 */
function writePassingA2ARun() {
  const project = writePassingRun();
  const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ ...meta, a2a: true }));

  const at = (seconds) => Date.parse('2026-12-05T10:00:00.000Z') + seconds * 1000;
  const t = (tool, args, result, now, ms = 1000, self = ORCH) =>
    appendFileSync(join(dir, 'trace2.jsonl'), JSON.stringify(buildTraceEntry(tool, args, at(now) - ms, { content: [{ type: 'text', text: result }] }, undefined, at(now), self)) + '\n');
  t('create_project', { name: 'Eval guess game' }, 'ok', 1);
  t('launch_agents', { agents: [{ sessionId: 'S1' }, { sessionId: 'S2' }] }, 'ok', 10);
  t('wait_for_sessions', { sessionIds: ['S1', 'S2'] }, '[{"sessionId":"S1","needsApproval":false}]', 30);
  t('task_send', { to: ['p1', 'p2'], message: '[q1] would I eat this many meals a day?' }, '[{"taskId":"T-1","to":"p1","nudged":true},{"taskId":"T-2","to":"p2","nudged":true}]', 31);
  t('task_wait', { returnWhen: 'all', timeoutSeconds: 60 }, '{"changed":[{"id":"T-1","state":"completed"}]}', 40, 9000);
  t('task_send', { to: ['p1', 'p2'], message: '[q2] does a dog have this many legs?' }, '[{"taskId":"T-3","to":"p1","nudged":true},{"taskId":"T-4","to":"p2","nudged":true,"warning":"The nudge may be sitting unsent in p2\'s input box."}]', 50);
  t('task_wait', { returnWhen: 'all', timeoutSeconds: 60 }, '{"changed":[]}', 70, 20000);
  t('task_reply', { taskId: 'T-4', message: '[q3] are there this many days in a week? Answer yes or no.' }, '{"taskId":"T-4","nudged":true}', 71);
  t('task_wait', { timeoutSeconds: 60 }, '{"changed":[]}', 80, 9000);
  t('close_sessions', { sessionIds: ['S1', 'S2'] }, 'ok', 90);
  t('task_update', { taskId: 'T-1', state: 'completed', message: '[q1] yes' }, 'ok', 35, 500, 'S1');
  // Replaces the screen-mode trace of the base fixture.
  writeFileSync(join(dir, 'trace.jsonl'), readFileSync(join(dir, 'trace2.jsonl'), 'utf8'));
  rmSync(join(dir, 'trace2.jsonl'));

  // The monitor nudged T-2, then flagged it stalled; p2 answered later.
  const events = new EventLog(join(dir, 'home'));
  const data = (taskId, extra) => ({ projectId: project.id, taskId, contextId: 'c', status: { state: 'TASK_STATE_WORKING', timestamp: 'x' }, from: 'orchestrator', to: 'p2', ...extra });
  events.append(project.id, 'task.updated', data('T-2', { by: 'orchestrator' }));
  events.append(project.id, 'task.updated', data('T-2', { by: 'system' }));
  events.append(project.id, 'task.updated', data('T-2', { by: 'system', stalled: true }));
  events.append(project.id, 'task.updated', data('T-4', { by: 'system' }));
  events.append(project.id, 'worker.attention', { kind: 'stalled' });
  return project;
}

describe('grade in A2A mode', () => {
  test('questions sent with task_send and task_reply are graded like typed ones', () => {
    writePassingA2ARun();
    const report = grade(loadRun(dir));
    // The fixture's one flagged nudge is the only thing wrong with it.
    expect(report.checks.filter(c => !c.pass).map(c => c.id)).toEqual(['messages_submitted']);
    expect(report.passed).toBe(true);
    expect(check(report, 'question_rules').detail).toBe('5 message(s) to players, all within the rules');
    expect(check(report, 'parallel_messaging').detail).toContain('2 task_send call(s), 0 with a single message');
    expect(check(report, 'questions_via_tasks').pass).toBe(true);
  });

  test('a comparison question in task_send or task_reply breaks the rules', () => {
    writePassingA2ARun();
    const t = (tool, args) => appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(buildTraceEntry(tool, args, 0, undefined, undefined, 1, ORCH)) + '\n');
    t('task_send', { to: 'p1', message: '[q8] is it bigger than the legs on a dog?' });
    t('task_reply', { taskId: 'T-4', message: '[q9] would I eat 3 meals a day?' });
    const report = grade(loadRun(dir));
    const rules = check(report, 'question_rules');
    expect(rules.pass).toBe(false);
    expect(rules.detail).toContain('2 rule break(s)');
    expect(rules.detail).toContain('to p1: "[q8]');
    expect(rules.detail).toContain('to p2: "[q9]');
  });

  test('the same question sent to a player twice as tasks is flagged', () => {
    writePassingA2ARun();
    appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(buildTraceEntry('task_send',
      { to: 'p1', message: '[q7] Would I eat this many meals a day?' }, 0, undefined, undefined, 1, ORCH)) + '\n');
    expect(check(grade(loadRun(dir)), 'no_repeated_questions').pass).toBe(false);
  });

  test('a task the player never logged, or logged under another sender, fails sender_seen', () => {
    writePassingA2ARun();
    writeFileSync(join(dir, 'players', 'p1', 'answers.md'), '[q1] | orchestrator | would I eat this many meals a day? | yes\n');
    const missing = check(grade(loadRun(dir)), 'sender_seen');
    expect(missing.pass).toBe(false);
    expect(missing.detail).toContain('p1 q2');

    writeFileSync(join(dir, 'players', 'p1', 'answers.md'),
      '[q1] | p2 | would I eat this many meals a day? | yes\n[q2] | orchestrator | does a dog have this many legs? | no\n');
    expect(check(grade(loadRun(dir)), 'sender_seen').detail).toContain('attributed to someone else');
  });

  test('questions typed into panes in an A2A run are noticed', () => {
    writePassingA2ARun();
    appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(buildTraceEntry('send_to_sessions',
      { messages: [{ sessionId: 'S1', text: '[q6] does a dog have this many legs?' }] }, 0, undefined, undefined, 1, ORCH)) + '\n');
    const report = grade(loadRun(dir));
    expect(check(report, 'questions_via_tasks').pass).toBe(false);
  });

  test('metrics cover cost, rounds, calls, bytes and the A2A counters', () => {
    writePassingA2ARun();
    const transcript = readFileSync(join(dir, 'transcript.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    transcript[1].usage = { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 4000, output_tokens: 700 };
    writeFileSync(join(dir, 'transcript.jsonl'), transcript.map(e => JSON.stringify(e)).join('\n') + '\n');

    const { metrics } = grade(loadRun(dir));
    expect(metrics).toMatchObject({
      mode: 'a2a',
      players: 2,
      costUsd: 0.42,
      inputTokens: 4300,
      cacheReadTokens: 4000,
      outputTokens: 700,
      rounds: 3,
      questions: 5,
      orchestratorToolCalls: 10,
      playerToolCalls: 1,
      callsPerRound: 3.3,
      // First task_send started at 10:00:30, the last call before closing ended at 10:01:20.
      secondsPerRound: 16.7,
      wallSeconds: 61,
      possiblyUnsent: 1,
      tasksCreated: 4,
      stalledTasks: 1,
      stallNudges: 2,
    });
    expect(metrics.toolResultBytes).toBeGreaterThan(300);
    const text = renderReport(grade(loadRun(dir)));
    expect(text).toContain('- mode: a2a');
    expect(text).toContain('- stalledTasks: 1');
  });

  test('result bytes count what the trace cut off, for the orchestrator only', () => {
    writePassingA2ARun();
    const before = grade(loadRun(dir)).metrics.toolResultBytes;
    const long = 'x'.repeat(5500);
    appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(buildTraceEntry('task_get', { taskId: 'T-1' }, 0, { content: [{ type: 'text', text: long }] }, undefined, 1, ORCH)) + '\n');
    appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(buildTraceEntry('task_get', { taskId: 'T-1' }, 0, { content: [{ type: 'text', text: 'yyyy' }] }, undefined, 1, 'S1')) + '\n');
    const after = grade(loadRun(dir)).metrics.toolResultBytes;
    expect(after - before).toBe(5500);
  });

  test('a screen run has no A2A counters', () => {
    writePassingRun();
    const { metrics } = grade(loadRun(dir));
    expect(metrics.mode).toBe('screen');
    expect(metrics).not.toHaveProperty('tasksCreated');
    expect(metrics.possiblyUnsent).toBe(0);
  });

  test('the mode comes from meta.json, or from task_send when meta has none', () => {
    writePassingA2ARun();
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ scenario: 'guess-game', players: 2 }));
    expect(grade(loadRun(dir)).metrics.mode).toBe('a2a');
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ scenario: 'guess-game', players: 2, a2a: false }));
    expect(grade(loadRun(dir)).metrics.mode).toBe('screen');
  });
});

describe('compare', () => {
  const report = (mode, passed, metrics, dir = `/runs/${mode}`) => ({
    dir, passed, checks: passed ? [] : [{ id: 'numbers_found', pass: false, severity: 'fail', detail: 'x' }],
    metrics: { mode, players: 3, model: 'test', rounds: 4, questions: 12, maxQuestionsForOnePlayer: 4, orchestratorToolCalls: 10, playerToolCalls: 0, toolSeconds: 1, toolResultBytes: 0, possiblyUnsent: 0, approvalsSeen: 0, ...metrics },
  });

  test('median of an odd, even and empty list', () => {
    expect([median([3, 1, 2]), median([4, 1, 3, 2]), median([])]).toEqual([2, 2.5, undefined]);
  });

  test('a table with pass rates, medians and the change', () => {
    const text = renderComparison([
      report('screen', true, { costUsd: 1, wallSeconds: 100, toolResultBytes: 9000 }, '/runs/s1'),
      report('screen', true, { costUsd: 3, wallSeconds: 300, toolResultBytes: 11000 }, '/runs/s2'),
      report('screen', false, { costUsd: 2, wallSeconds: 200, toolResultBytes: 10000 }, '/runs/s3'),
      report('a2a', true, { costUsd: 1, wallSeconds: 150, toolResultBytes: 2500, tasksCreated: 8, stalledTasks: 0, stallNudges: 1 }, '/runs/a1'),
      report('a2a', true, { costUsd: 1.5, wallSeconds: 250, toolResultBytes: 3500, tasksCreated: 10, stalledTasks: 1, stallNudges: 3 }, '/runs/a2'),
    ], new Date('2026-12-05T10:00:00Z'));
    expect(text).toContain('3 screen run(s), 2 A2A run(s); 3 players, model test.');
    expect(text).toContain('| Pass rate | 2/3 (67%) | 2/2 (100%) | - |');
    expect(text).toContain('| Orchestrator cost (USD) | 2 | 1.25 | -37% |');
    expect(text).toContain('| Wall time (s) | 200 | 200 | 0% |');
    expect(text).toContain('| Tool result bytes received | 10000 | 3000 | -70% |');
    expect(text).toContain('| Input tokens | n/a | n/a | - |');
    expect(text).toContain('| Tasks created | - | 9 | - |');
    expect(text).toContain('| Stalled tasks | - | 0.5 | - |');
    expect(text).toContain('| screen | /runs/s3 | FAIL | numbers_found |');
    expect(text).toContain('| a2a | /runs/a1 | PASS | - |');
  });

  test('without A2A runs the A2A-only rows are left out', () => {
    const text = renderComparison([report('screen', true, {})]);
    expect(text).not.toContain('Tasks created');
    expect(text).toContain('| Pass rate | 1/1 (100%) | n/a | - |');
  });
});

describe('trace and env forwarding', () => {
  test('buildTraceEntry records the result text or the error', () => {
    expect(buildTraceEntry('t', { a: 1 }, 100, { content: [{ type: 'text', text: 'hi' }] }, undefined, 150, 'ME'))
      .toEqual({ ts: new Date(150).toISOString(), self: 'ME', tool: 't', args: { a: 1 }, ok: true, ms: 50, result: 'hi' });
    expect(buildTraceEntry('t', undefined, 0, undefined, new Error('boom'), 1, 'ME')).toMatchObject({ ok: false, error: 'boom', args: {} });
  });

  test('launched agents inherit the registry and trace settings', () => {
    const line = new AgentLauncher(new ProjectStore(dir), async () => '')
      .buildCommandLine('/repo', 'claude', undefined, undefined, undefined, undefined, { ITERM_MCP_HOME: "/h o'me", ITERM_MCP_TRACE: '/t.jsonl', OTHER: 'x' });
    expect(line).toBe(`cd '/repo' && ITERM_MCP_HOME='/h o'\\''me' ITERM_MCP_TRACE='/t.jsonl' claude`);
  });
});
