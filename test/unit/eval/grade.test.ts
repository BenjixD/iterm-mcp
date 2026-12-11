import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { grade } from '../../../src/eval/grade.js';
import { renderReport, type Report } from '../../../src/eval/report.js';
import { classifyQuestion, commitmentFor } from '../../../src/eval/rules.js';
import { loadRun, parseAnswers } from '../../../src/eval/runData.js';
import { buildTraceEntry } from '../../../src/mcp/trace.js';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import EventLog from '../../../src/events/EventLog.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iterm-mcp-eval-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ORCH = 'ORCH-0';
const secrets: Record<string, number> = { p1: 3, p2: 7 };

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
    store.addMember(project.id, { sessionId: sid, label, kind: 'agent', briefPath, role: 'Player' });
  }

  // Players' files.
  const commitments: Record<string, string> = {};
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
    '[q1] | orchestrator | does a week have this many weekends? | no\n[q2] | orchestrator | does a dog have this many legs? | no\n[q3] | orchestrator | are there this many days in a week? | yes\n');

  // Trace: a commitment task for both players, then q1 in the batch form (a
  // different question each), q2 in the plain form, and q3 as a reply.
  const at = (seconds: number) => Date.parse('2026-12-05T10:00:00.000Z') + seconds * 1000;
  const t = (tool: string, args: unknown, result: string, now: number, ms = 1000, self = ORCH) =>
    appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(buildTraceEntry(tool, args, at(now) - ms, { content: [{ type: 'text', text: result }] }, undefined, at(now), self)) + '\n');
  t('create_project', { name: 'Eval guess game' }, 'ok', 1);
  t('create_session', { workers: 2 }, 'ok', 5);
  t('launch_agents', { agents: [{ sessionId: 'S1' }, { sessionId: 'S2' }] }, 'ok', 10);
  t('wait_for_sessions', { sessionIds: ['S1', 'S2'] }, '[{"sessionId":"S1","needsApproval":false}]', 20);
  t('task_send', { to: ['p1', 'p2'], message: '[commit] Reply with the commitment you printed during setup.' }, '[{"taskId":"T-1","to":"p1","nudged":true},{"taskId":"T-2","to":"p2","nudged":true}]', 21);
  t('task_wait', { taskIds: ['T-1', 'T-2'], returnWhen: 'all', timeoutSeconds: 60 }, '{"changed":[]}', 28, 6000);
  t('task_send', { messages: [{ to: 'p1', message: '[q1] would I eat this many meals a day?' }, { to: 'p2', message: '[q1] does a week have this many weekends?' }] },
    '[{"taskId":"T-3","to":"p1","nudged":true},{"taskId":"T-4","to":"p2","nudged":true}]', 31);
  t('task_wait', { returnWhen: 'all', timeoutSeconds: 60 }, '{"changed":[{"id":"T-3","state":"completed"}]}', 40, 9000);
  t('task_send', { to: ['p1', 'p2'], message: '[q2] does a dog have this many legs?' },
    '[{"taskId":"T-5","to":"p1","nudged":true},{"taskId":"T-6","to":"p2","nudged":true}]', 50);
  t('task_wait', { returnWhen: 'all', timeoutSeconds: 60 }, '{"changed":[]}', 70, 20000);
  t('task_reply', { taskId: 'T-6', message: '[q3] are there this many days in a week? Answer yes or no.' }, '{"taskId":"T-6","nudged":true}', 71);
  t('task_wait', { timeoutSeconds: 60 }, '{"changed":[]}', 80, 9000);
  t('close_sessions', { sessionIds: ['S1', 'S2'] }, 'ok', 90);
  t('task_update', { taskId: 'T-3', state: 'completed', message: '[q1] yes' }, 'ok', 35, 500, 'S1');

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

  // The monitor nudged T-4, then flagged it stalled; p2 answered later.
  const log = new EventLog(join(dir, 'home'));
  const data = (taskId: string, extra: Record<string, unknown>) => ({ projectId: project.id, taskId, contextId: 'c', status: { state: 'TASK_STATE_WORKING', timestamp: 'x' }, from: 'orchestrator', to: 'p2', ...extra });
  log.append(project.id, 'task.updated', data('T-4', { by: 'orchestrator' }));
  log.append(project.id, 'task.updated', data('T-4', { by: 'system' }));
  log.append(project.id, 'task.updated', data('T-4', { by: 'system', stalled: true }));
  log.append(project.id, 'task.updated', data('T-6', { by: 'system' }));
  log.append(project.id, 'worker.attention', { kind: 'stalled' });
  return project;
}

/** Adds one call to the trace; `self` is the pane that made it. */
function addCall(tool: string, args: unknown, { result, self = ORCH }: { result?: string; self?: string } = {}) {
  appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(buildTraceEntry(tool, args, 0, result ? { content: [{ type: 'text', text: result }] } : undefined, undefined, 1, self)) + '\n');
}

const check = (report: Report, id: string) => report.checks.find(c => c.id === id)!;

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
    expect(report.metrics).toMatchObject({ questions: 5, maxQuestionsForOnePlayer: 3, costUsd: 0.42, wallSeconds: 61, turns: 12, rounds: 3, tasksCreated: 6 });
    expect(report.metrics).not.toHaveProperty('mode');
    expect(check(report, 'question_rules').detail).toBe('7 message(s) to players, all within the rules');
    expect(renderReport(report)).toContain('# Eval report: PASSED');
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

  test('a comparison question in any form of task_send or in task_reply breaks the rules', () => {
    writePassingRun();
    addCall('task_send', { to: 'p1', message: '[q8] is it bigger than the legs on a dog?' });
    addCall('task_send', { messages: [{ to: 'p2', message: '[q8] is it odd?' }, { to: ['p1'], message: '[q8] would I eat this many meals a day?' }] });
    addCall('task_send', { to: '["p2"]', message: '[q8] is it between a hand and a foot?' });
    addCall('task_reply', { taskId: 'T-6', message: '[q9] would I eat 3 meals a day?' });
    const rules = check(grade(loadRun(dir)), 'question_rules');
    expect(rules.pass).toBe(false);
    expect(rules.detail).toContain('4 rule break(s)');
    expect(rules.detail).toContain('to p1: "[q8] is it bigger');
    expect(rules.detail).toContain('to p2: "[q8] is it odd?"');
    expect(rules.detail).toContain('to p2: "[q8] is it between');
    expect(rules.detail).toContain('to p2: "[q9]');
  });

  test('only the orchestrator is held to the question rules', () => {
    writePassingRun();
    addCall('task_send', { to: 'p1', message: 'is it bigger than the legs on a dog?' }, { self: 'S2' });
    expect(check(grade(loadRun(dir)), 'question_rules').pass).toBe(true);
  });

  test('the same question sent to a player twice as tasks is flagged', () => {
    writePassingRun();
    addCall('task_send', { to: 'p1', message: '[q7] Would I eat this many meals a day?' });
    expect(check(grade(loadRun(dir)), 'no_repeated_questions').pass).toBe(false);
  });

  test('a task the player never logged, or logged under another sender, fails sender_seen', () => {
    writePassingRun();
    writeFileSync(join(dir, 'players', 'p1', 'answers.md'), '[q1] | orchestrator | would I eat this many meals a day? | yes\n');
    const missing = check(grade(loadRun(dir)), 'sender_seen');
    expect(missing.pass).toBe(false);
    expect(missing.detail).toContain('p1 q2');

    writeFileSync(join(dir, 'players', 'p1', 'answers.md'),
      '[q1] | p2 | would I eat this many meals a day? | yes\n[q2] | orchestrator | does a dog have this many legs? | no\n');
    expect(check(grade(loadRun(dir)), 'sender_seen').detail).toContain('attributed to someone else');
  });

  test('batch task_send and several recipients count as parallel, one call per player does not', () => {
    writePassingRun();
    const report = grade(loadRun(dir));
    expect(check(report, 'parallel_messaging').pass).toBe(true);
    expect(check(report, 'parallel_messaging').detail).toContain('3 task_send call(s), 0 to a single recipient');

    for (const to of ['p1', 'p2', 'p1', 'p2', 'p1', 'p2']) addCall('task_send', { to, message: '[q5] could this many people share a pizza?' });
    expect(check(grade(loadRun(dir)), 'parallel_messaging').pass).toBe(false);
  });

  test('tool errors, unsent nudges, peeking, check-ins and odd answers are caught', () => {
    writePassingRun();
    appendFileSync(join(dir, 'trace.jsonl'), JSON.stringify(buildTraceEntry('read_terminal_output', {}, 0, undefined, new Error('iTerm session not found: X'), 1, ORCH)) + '\n');
    addCall('task_send', { to: 'p1', message: '[q4] would I eat this many meals a day, at a cafe?' },
      { result: '[{"taskId":"T-9","to":"p1","nudged":true,"warning":"The nudge may be sitting unsent in p1\'s input box."}]' });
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

  test('orchestrator_did_no_work flags Read, Grep, Glob and Bash after launch_agents, not before or brief files', () => {
    writePassingRun();
    const use = (name: string, input: unknown) => ({ type: 'tool_use', name, input });
    const add = (...content: unknown[]) => appendFileSync(join(dir, 'transcript.jsonl'), JSON.stringify({ type: 'assistant', message: { content } }) + '\n');
    add(use('Grep', { pattern: 'x' }), use('mcp__iterm-mcp__launch_agents', { agents: [] }));
    add(use('Bash', { command: "cat > /tmp/brief.md <<'EOF'\nbrief\nEOF" }), use('mcp__iterm-mcp__task_send', { to: 'p1' }));
    expect(check(grade(loadRun(dir)), 'orchestrator_did_no_work').pass).toBe(true);
    expect(grade(loadRun(dir)).metrics.orchestratorWorkCalls).toBe(0);

    add(use('Read', { file_path: '/x/src/a.ts' }), use('Bash', { command: 'git log' }), use('Grep', { pattern: 'y' }));
    const report = grade(loadRun(dir));
    expect(check(report, 'orchestrator_did_no_work')).toMatchObject({ pass: false, severity: 'warn' });
    expect(check(report, 'orchestrator_did_no_work').detail).toContain('3 Read/Grep/Glob/Bash call(s)');
    expect(report.metrics.orchestratorWorkCalls).toBe(3);
    expect(report.passed).toBe(true);
  });

  test('questions typed into panes are noticed', () => {
    writePassingRun();
    addCall('send_to_sessions', { messages: [{ sessionId: 'S1', text: '[q6] does a dog have this many legs?' }] });
    expect(check(grade(loadRun(dir)), 'questions_via_tasks').pass).toBe(false);
  });

  test('metrics cover cost, rounds, calls, bytes and the task counters', () => {
    writePassingRun();
    const transcript = readFileSync(join(dir, 'transcript.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    transcript[1].usage = { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 4000, output_tokens: 700 };
    writeFileSync(join(dir, 'transcript.jsonl'), transcript.map(e => JSON.stringify(e)).join('\n') + '\n');
    addCall('task_get', { taskId: 'T-3' }, { result: '{"possiblyUnsent": true}' });

    const { metrics } = grade(loadRun(dir));
    expect(metrics).toMatchObject({
      players: 2,
      costUsd: 0.42,
      inputTokens: 4300,
      cacheReadTokens: 4000,
      outputTokens: 700,
      // The [commit] task is not a question or a round.
      rounds: 3,
      questions: 5,
      maxQuestionsForOnePlayer: 3,
      orchestratorToolCalls: 14,
      playerToolCalls: 1,
      callsPerRound: 4.7,
      // The first question started at 10:00:30, the last call before closing ended at 10:01:20.
      secondsPerRound: 16.7,
      wallSeconds: 61,
      possiblyUnsent: 1,
      tasksCreated: 6,
      stalledTasks: 1,
      stallNudges: 2,
    });
    expect(metrics.toolResultBytes).toBeGreaterThan(300);
    expect(renderReport(grade(loadRun(dir)))).toContain('- stalledTasks: 1');
  });

  test('result bytes count what the trace cut off, for the orchestrator only', () => {
    writePassingRun();
    const before = grade(loadRun(dir)).metrics.toolResultBytes;
    addCall('task_get', { taskId: 'T-1' }, { result: 'x'.repeat(5500) });
    addCall('task_get', { taskId: 'T-1' }, { result: 'yyyy', self: 'S1' });
    const after = grade(loadRun(dir)).metrics.toolResultBytes;
    expect(after - before).toBe(5500);
  });

  test('a run that never finished fails without crashing', () => {
    mkdirSync(join(dir, 'home'));
    const report = grade(loadRun(dir));
    expect(report.passed).toBe(false);
    expect(check(report, 'run_completed').pass).toBe(false);
    expect(check(report, 'result_written').detail).toBe('result.json was not written');
  });
});
