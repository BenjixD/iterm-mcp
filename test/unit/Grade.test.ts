// @ts-nocheck
import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyQuestion, commitmentFor, grade, loadRun, parseAnswers, renderReport } from '../../src/eval/grade.js';
import { buildTraceEntry } from '../../src/Trace.js';
import ProjectStore from '../../src/ProjectStore.js';
import AgentLauncher from '../../src/AgentLauncher.js';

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
    expect(report.metrics).toMatchObject({ questions: 5, maxQuestionsForOnePlayer: 3, costUsd: 0.42, durationSeconds: 61, turns: 12 });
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
